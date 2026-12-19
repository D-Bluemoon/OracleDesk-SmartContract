/**
 * Redis-backed payment ledger for multi-instance x402 (#343).
 *
 * Layout (all keys under `x402:`):
 *  - `x402:pay:{id}`            hash: `entry` (the PaymentEntry JSON), and the
 *                               CAS fields `state`, `fence`, `updatedAt`;
 *  - `x402:pay:active`          zset of `verifying`/`settling` ids by updatedAt;
 *  - `x402:pay:state:{state}`   zset per state by updatedAt (listByState,
 *                               countByState);
 *  - `x402:refund:{id}` / `x402:refunds`  refund records and their index.
 *
 * Every transition is a Lua CAS on (state, fence): the new entry is computed
 * in JS from the entry read, and the script writes it only if the stored
 * state and fence are still the ones read, the state is in `from`, and the
 * caller's fence is not stale. The fencing rule itself is `checkFence`,
 * shared with the memory and SQLite ledgers. Terminal rows expire after
 * `X402_LEDGER_RETENTION_DAYS` (default 30).
 */
import {
  checkFence,
  LedgerConflict,
  type FencedTransition,
  type LeaseProbe,
  type PaymentClaim,
  type PaymentEntry,
  type PaymentLedger,
  type PaymentState,
  type RefundRecord,
  type RefundState,
  type RefundStore,
  applyPatch,
} from "./payment-ledger.js";
import { leaseKey } from "./payment-leases.js";

/** The subset of ioredis this module uses. */
export interface RedisClient {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
  hget(key: string, field: string): Promise<string | null>;
  get(key: string): Promise<string | null>;
  exists(...keys: string[]): Promise<number>;
  zrangebyscore(key: string, min: string | number, max: string | number, ...args: (string | number)[]): Promise<string[]>;
  zrange(key: string, start: number, stop: number): Promise<string[]>;
  zcard(key: string): Promise<number>;
  set(key: string, value: string, ...args: (string | number)[]): Promise<unknown>;
  config(op: "GET", name: string): Promise<unknown>;
  quit(): Promise<unknown>;
}

const P = "x402:pay:";
const ACTIVE = `${P}active`;
const stateKey = (s: PaymentState) => `${P}state:${s}`;
const ALL_STATES: PaymentState[] = [
  "verifying", "settling", "settled", "delivered", "failed", "failed_unconfirmed",
  "failed_final", "needs_operator", "indeterminate", "refund_pending", "refunding",
  "refunded", "refund_failed",
];
/** Rows that no process will move again: safe to expire after retention. */
const TERMINAL = new Set<PaymentState>(["delivered", "failed", "failed_final", "refunded"]);

const CLAIM = `
if redis.call('EXISTS', KEYS[1]) == 1 then return redis.call('HGET', KEYS[1], 'entry') end
redis.call('HSET', KEYS[1], 'entry', ARGV[1], 'state', 'verifying', 'fence', ARGV[2], 'updatedAt', ARGV[3])
redis.call('ZADD', KEYS[2], ARGV[3], ARGV[4])
redis.call('ZADD', KEYS[3], ARGV[3], ARGV[4])
return false
`;

// KEYS: hash, active, old state zset, new state zset
// ARGV: expected state, expected fence, caller fence (or ''), next entry,
//       next state, next fence, updatedAt, id, retention ms (or ''), active?
const TRANSITION = `
local st = redis.call('HGET', KEYS[1], 'state')
if not st then return 'missing' end
if st ~= ARGV[1] then return 'state' end
local fence = tonumber(redis.call('HGET', KEYS[1], 'fence') or '0')
if fence ~= tonumber(ARGV[2]) then return 'fence' end
if ARGV[3] ~= '' and tonumber(ARGV[3]) < fence then return 'fence' end
redis.call('HSET', KEYS[1], 'entry', ARGV[4], 'state', ARGV[5], 'fence', ARGV[6], 'updatedAt', ARGV[7])
redis.call('ZREM', KEYS[3], ARGV[8])
redis.call('ZADD', KEYS[4], ARGV[7], ARGV[8])
if ARGV[10] == '1' then redis.call('ZADD', KEYS[2], ARGV[7], ARGV[8]) else redis.call('ZREM', KEYS[2], ARGV[8]) end
if ARGV[9] ~= '' then redis.call('PEXPIRE', KEYS[1], ARGV[9]) else redis.call('PERSIST', KEYS[1]) end
return 'ok'
`;

export interface RedisPaymentLedgerOptions {
  retentionDays?: number;
  /** Largest `responseBody` + `traceBytes` stored per payment (bytes). */
  maxBodyBytes?: number;
}

export class RedisPaymentLedger implements PaymentLedger {
  readonly refunds: RefundStore;
  private readonly retentionMs: number;
  private readonly maxBodyBytes: number;

  constructor(private readonly redis: RedisClient, opts: RedisPaymentLedgerOptions = {}) {
    this.retentionMs = Math.round((opts.retentionDays ?? 30) * 86_400_000);
    this.maxBodyBytes = opts.maxBodyBytes ?? 4 * 1024 * 1024;
    this.refunds = new RedisRefundStore(redis);
  }

  static async connect(url: string, opts: RedisPaymentLedgerOptions = {}): Promise<RedisPaymentLedger> {
    const moduleName = "ioredis";
    let Redis: new (url: string, o: object) => RedisClient & { connect(): Promise<void> };
    try {
      ({ default: Redis } = (await import(moduleName)) as { default: typeof Redis });
    } catch (error) {
      throw new Error("X402_STORE=redis requires the optional dependency ioredis (npm install ioredis)", { cause: error });
    }
    const client = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
    await client.connect();
    return new RedisPaymentLedger(client, opts);
  }

  /**
   * Fails unless Redis persists with AOF: a lost `settling` row would let a
   * retried payment settle twice. `X402_ALLOW_VOLATILE_REDIS=1` overrides
   * (tests, or a managed Redis that hides CONFIG but is known durable).
   */
  async assertDurable(allowVolatile = process.env.X402_ALLOW_VOLATILE_REDIS === "1"): Promise<void> {
    if (allowVolatile) return;
    let aof: unknown;
    try {
      aof = await this.redis.config("GET", "appendonly");
    } catch (error) {
      throw new Error("Cannot read Redis appendonly; set X402_ALLOW_VOLATILE_REDIS=1 if persistence is guaranteed", { cause: error });
    }
    const v = Array.isArray(aof) ? aof[1] : undefined;
    if (v !== "yes") throw new Error("Redis must run with appendonly yes for the x402 ledger (or X402_ALLOW_VOLATILE_REDIS=1)");
  }

  async claim(e: PaymentClaim, f?: FencedTransition) {
    const size = Buffer.byteLength(e.responseBody ?? "") + Buffer.byteLength(e.traceBytes ?? "");
    if (size > this.maxBodyBytes) throw new Error(`payment record of ${size} bytes exceeds X402_REDIS_MAX_BODY_BYTES`);
    const now = Date.now();
    const entry: PaymentEntry = {
      ...e,
      state: "verifying",
      createdAt: now,
      updatedAt: now,
      ...(f ? { fence: f.fence, ...(f.owner ? { owner: f.owner } : {}) } : {}),
    };
    const existing = (await this.redis.eval(
      CLAIM, 3, P + e.paymentId, ACTIVE, stateKey("verifying"),
      JSON.stringify(entry), String(entry.fence ?? 0), String(now), e.paymentId,
    )) as string | null;
    if (existing) return { created: false, entry: JSON.parse(existing) as PaymentEntry };
    return { created: true, entry };
  }

  async get(id: string) {
    const raw = await this.redis.hget(P + id, "entry");
    return raw ? (JSON.parse(raw) as PaymentEntry) : undefined;
  }

  async transition(
    id: string,
    from: PaymentState[],
    to: PaymentState,
    patch: Partial<PaymentEntry> = {},
    f?: FencedTransition,
  ) {
    const e = await this.get(id);
    if (!e || !from.includes(e.state)) throw new LedgerConflict(`Payment ${id}: state conflict`);
    checkFence(e, to, f);
    const next = applyPatch(e, to, patch, f);
    const r = await this.redis.eval(
      TRANSITION, 4, P + id, ACTIVE, stateKey(e.state), stateKey(to),
      e.state, String(e.fence ?? 0), f ? String(f.fence) : "",
      JSON.stringify(next), to, String(next.fence ?? 0), String(next.updatedAt), id,
      TERMINAL.has(to) ? String(this.retentionMs) : "",
      to === "verifying" || to === "settling" ? "1" : "0",
    );
    if (r !== "ok") throw new LedgerConflict(`Payment ${id}: ${r} conflict`);
    return next;
  }

  /** Never touches a row whose lease (`lock:pay:{id}`) still exists. */
  async reconcileStuck(olderThanMs: number, isHeld?: LeaseProbe) {
    const ids = await this.redis.zrangebyscore(ACTIVE, "-inf", Date.now() - olderThanMs);
    let count = 0;
    for (const id of ids) {
      if ((await this.redis.exists(`lock:${leaseKey(id)}`)) === 1) continue;
      if (await isHeld?.(id)) continue;
      try {
        await this.transition(id, ["verifying", "settling"], "indeterminate", {
          error: "Interrupted payment; inspect before reconciliation",
        });
        count++;
      } catch (error) {
        if (!(error instanceof LedgerConflict)) throw error;
      }
    }
    return count;
  }

  async listByState(states: PaymentState[], olderThanMs: number, limit: number) {
    const cutoff = Date.now() - olderThanMs;
    const out: PaymentEntry[] = [];
    for (const s of states)
      for (const id of await this.redis.zrangebyscore(stateKey(s), "-inf", cutoff, "LIMIT", 0, limit)) {
        const e = await this.get(id);
        if (e && e.state === s) out.push(e);
      }
    return out.sort((a, b) => a.updatedAt - b.updatedAt).slice(0, limit);
  }

  async countByState() {
    const counts: Partial<Record<PaymentState, number>> = {};
    for (const s of ALL_STATES) {
      const n = await this.redis.zcard(stateKey(s));
      if (n) counts[s] = n;
    }
    return counts;
  }

  close() {
    void this.redis.quit().catch(() => {});
  }
}

const R = "x402:refund:";
const REFUNDS = "x402:refunds";
const REFUND_INSERT = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX') then
  redis.call('ZADD', KEYS[2], ARGV[2], ARGV[3])
  return 1
end
return 0
`;

class RedisRefundStore implements RefundStore {
  constructor(private readonly redis: RedisClient) {}
  async insert(r: RefundRecord) {
    return (await this.redis.eval(REFUND_INSERT, 2, R + r.paymentId, REFUNDS, JSON.stringify(r), r.createdAt, r.paymentId)) === 1;
  }
  async get(id: string) {
    const raw = await this.redis.get(R + id);
    return raw ? (JSON.parse(raw) as RefundRecord) : undefined;
  }
  async update(id: string, patch: Partial<Omit<RefundRecord, "refundId" | "paymentId" | "createdAt">>) {
    const r = await this.get(id);
    if (!r) throw new LedgerConflict(`Refund for ${id}: not found`);
    const next = { ...r, ...patch, updatedAt: Date.now() };
    await this.redis.set(R + id, JSON.stringify(next), "XX");
    return next;
  }
  async sumSince(since: number) {
    let sum = 0n;
    for (const id of await this.redis.zrangebyscore(REFUNDS, `(${since}`, "+inf")) {
      const r = await this.get(id);
      if (r && r.state !== "rejected") sum += BigInt(r.amount);
    }
    return sum;
  }
  async list(state: RefundState | undefined, cursor: number, limit: number) {
    const all: RefundRecord[] = [];
    for (const id of await this.redis.zrange(REFUNDS, 0, -1)) {
      const r = await this.get(id);
      if (r && (!state || r.state === state)) all.push(r);
    }
    all.sort((a, b) => a.createdAt - b.createdAt || a.refundId.localeCompare(b.refundId));
    return { items: all.slice(cursor, cursor + limit), next: cursor + limit < all.length ? cursor + limit : undefined };
  }
}
