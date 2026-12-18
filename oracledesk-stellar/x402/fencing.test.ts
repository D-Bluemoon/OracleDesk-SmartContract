/**
 * #343: fenced ledger transitions (memory, SQLite and, when REDIS_URL is
 * set, Redis), payment leases, and a two-replica scenario on shared Redis.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LedgerConflict,
  MemoryPaymentLedger,
  SqlitePaymentLedger,
  type PaymentClaim,
  type PaymentLedger,
} from "./payment-ledger.js";
import { LeaseLost, PaymentLeases } from "./payment-leases.js";
import { RedisPaymentLedger, type RedisClient } from "./redis-payment-ledger.js";
import { MemoryStore, RedisStore, type SharedStore } from "./store.js";

const REDIS_URL = process.env.REDIS_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const claimOf = (id = `p${process.pid}-${Date.now()}-${seq++}`): PaymentClaim => ({
  paymentId: id,
  traceId: "1",
  traceHash: "abc",
  network: "stellar:testnet",
  payTo: "dest",
  amount: "100000",
  asset: "USDC",
  expiresAt: Date.now() + 60_000,
  responseBody: '{"ok":true}',
});

async function redisLedger(): Promise<{ ledger: RedisPaymentLedger; client: RedisClient & { flushdb(): Promise<unknown> } }> {
  const { default: Redis } = (await import("ioredis")) as unknown as {
    default: new (url: string) => RedisClient & { flushdb(): Promise<unknown> };
  };
  const client = new Redis(REDIS_URL!);
  return { ledger: new RedisPaymentLedger(client, { retentionDays: 1 }), client };
}

const ledgers: [string, () => Promise<{ ledger: PaymentLedger; done: () => Promise<void> }>][] = [
  ["memory", async () => ({ ledger: new MemoryPaymentLedger(), done: async () => {} })],
  ["sqlite", async () => {
    const ledger = new SqlitePaymentLedger(":memory:");
    return { ledger, done: async () => ledger.close() };
  }],
];
if (REDIS_URL)
  ledgers.push(["redis", async () => {
    const { ledger } = await redisLedger();
    return { ledger, done: async () => ledger.close() };
  }]);

for (const [kind, make] of ledgers) {
  test(`${kind}: stale fences conflict, takeover only from verifying`, async () => {
    const { ledger, done } = await make();
    try {
      const c = claimOf();
      const { entry } = await ledger.claim(c, { fence: 1, owner: "A" });
      assert.equal(entry.fence, 1);
      assert.equal(entry.owner, "A");
      // B takes over the verifying row with a higher fence (A's lease expired).
      const taken = await ledger.transition(c.paymentId, ["verifying"], "settling", { settleStartedAt: 5 }, { fence: 2, owner: "B" });
      assert.equal(taken.fence, 2);
      assert.equal(taken.owner, "B");
      assert.equal(taken.settleStartedAt, 5);
      // A's late transition fails.
      await assert.rejects(
        ledger.transition(c.paymentId, ["settling"], "settled", {}, { fence: 1, owner: "A" }),
        LedgerConflict,
      );
      // A third holder cannot pull a settling row anywhere but indeterminate.
      await assert.rejects(
        ledger.transition(c.paymentId, ["settling"], "settled", {}, { fence: 3 }),
        LedgerConflict,
      );
      const ind = await ledger.transition(c.paymentId, ["settling"], "indeterminate", {}, { fence: 3 });
      assert.equal(ind.state, "indeterminate");
      assert.equal((await ledger.get(c.paymentId))?.fence, 3);
      // The owner's own fence still works on its own rows; unfenced callers are unchanged.
      const d = claimOf();
      await ledger.claim(d, { fence: 7 });
      await ledger.transition(d.paymentId, ["verifying"], "settling", {}, { fence: 7 });
      await ledger.transition(d.paymentId, ["settling"], "settled", {}, { fence: 7 });
      const u = claimOf();
      await ledger.claim(u);
      await ledger.transition(u.paymentId, ["verifying"], "failed");
    } finally {
      await done();
    }
  });

  test(`${kind}: reconcileStuck skips rows whose lease is held`, async () => {
    const { ledger, done } = await make();
    try {
      const held = claimOf();
      const free = claimOf();
      await ledger.claim(held, { fence: 1 });
      await ledger.claim(free, { fence: 1 });
      const n = await ledger.reconcileStuck(0, async (id) => id === held.paymentId);
      assert.ok(n >= 1);
      assert.equal((await ledger.get(held.paymentId))?.state, "verifying");
      assert.equal((await ledger.get(free.paymentId))?.state, "indeterminate");
    } finally {
      await done();
    }
  });
}

const stores: [string, () => Promise<SharedStore>][] = [["memory", async () => new MemoryStore()]];
if (REDIS_URL) stores.push(["redis", () => RedisStore.create(REDIS_URL)]);

for (const [kind, make] of stores) {
  test(`${kind}: payment leases renew with the real token, detect loss and release`, async () => {
    const store = await make();
    const leases = new PaymentLeases(store, { ttlMs: 150 });
    try {
      const id = `lease-${Date.now()}-${seq++}`;
      const a = await leases.acquire(id);
      assert.ok(a);
      assert.equal(await leases.acquire(id), undefined, "exclusive");
      // Renewal (every ttl/3) keeps it alive well past one ttl.
      await sleep(400);
      assert.equal(a.lost, false);
      await leases.assertHeld(a);
      assert.equal(await leases.acquire(id), undefined);
      // Crash: renewal stops, the lease expires and B gets a higher fence.
      leases.abandon(a);
      await sleep(250);
      const b = await leases.acquire(id);
      assert.ok(b);
      assert.ok(b.fence > a.fence);
      await assert.rejects(leases.assertHeld(a), LeaseLost);
      assert.equal(await leases.release(a), false, "stale release is a no-op");
      assert.equal(await leases.held(id), true);
      assert.equal(await leases.release(b), true);
      assert.equal(await leases.held(id), false);
    } finally {
      leases.close();
      await store.close();
    }
  });
}

test("two replicas on shared Redis settle a payment at most once", { skip: !REDIS_URL && "REDIS_URL not set" }, async () => {
  // Each replica has its own connections, like two processes.
  const [ra, rb] = [await redisLedger(), await redisLedger()];
  const [sa, sb] = [await RedisStore.create(REDIS_URL!), await RedisStore.create(REDIS_URL!)];
  const A = { ledger: ra.ledger, leases: new PaymentLeases(sa, { ttlMs: 200 }), id: "A" };
  const B = { ledger: rb.ledger, leases: new PaymentLeases(sb, { ttlMs: 200 }), id: "B" };
  const settles = new Map<string, number>();
  const settle = async (id: string) => {
    await sleep(50);
    settles.set(id, (settles.get(id) ?? 0) + 1);
    return `tx-${id}`;
  };
  /** The trace-api flow, reduced to its ledger and lease steps. */
  async function serve(r: typeof A, c: PaymentClaim, opts: { crashMidSettle?: boolean } = {}) {
    const existing = await r.ledger.get(c.paymentId);
    if (existing && existing.state !== "verifying") return existing.state;
    const lease = await r.leases.acquire(c.paymentId);
    if (!lease) return "busy";
    const fence = { fence: lease.fence, owner: r.id };
    try {
      const claim = await r.ledger.claim(c, fence);
      if (!claim.created && claim.entry.state !== "verifying") return claim.entry.state;
      await r.leases.assertHeld(lease);
      await r.ledger.transition(c.paymentId, ["verifying"], "settling", { settleStartedAt: Date.now() }, fence);
      if (opts.crashMidSettle) {
        r.leases.abandon(lease);
        void settle(c.paymentId);
        return "crashed";
      }
      const tx = await settle(c.paymentId);
      await r.ledger.transition(c.paymentId, ["settling"], "settled", { settlementTx: tx }, fence);
      await r.ledger.transition(c.paymentId, ["settled"], "delivered", {}, fence);
      return "delivered";
    } finally {
      if (!opts.crashMidSettle) await r.leases.release(lease);
    }
  }
  try {
    // Concurrent: exactly one settle; the loser is busy or replays.
    const c1 = claimOf();
    const out = await Promise.all([serve(A, c1), serve(B, c1)]);
    assert.equal(settles.get(c1.paymentId), 1);
    assert.ok(out.includes("delivered"));
    assert.equal(await serve(B, c1), "delivered", "a retry replays");
    assert.equal(settles.get(c1.paymentId), 1);

    // A crashes mid-settle: B's retry must never settle again.
    const c2 = claimOf();
    assert.equal(await serve(A, c2, { crashMidSettle: true }), "crashed");
    assert.equal(await serve(B, c2), "settling");
    await B.ledger.reconcileStuck(0);
    assert.equal((await B.ledger.get(c2.paymentId))?.state, "settling", "lease still live");
    await sleep(300);
    await B.ledger.reconcileStuck(0);
    assert.equal((await B.ledger.get(c2.paymentId))?.state, "indeterminate", "expired lease");
    assert.equal(await serve(B, c2), "indeterminate");
    assert.equal(settles.get(c2.paymentId), 1);

    // Lease expiry during a slow verify: B takes over with a higher fence and
    // A's late transition conflicts.
    const c3 = claimOf();
    const la = (await A.leases.acquire(c3.paymentId))!;
    await A.ledger.claim(c3, { fence: la.fence, owner: "A" });
    A.leases.abandon(la);
    await sleep(250);
    assert.equal(await serve(B, c3), "delivered");
    await assert.rejects(
      A.ledger.transition(c3.paymentId, ["verifying"], "settling", {}, { fence: la.fence }),
      LedgerConflict,
    );
    assert.equal(settles.get(c3.paymentId), 1);
  } finally {
    A.leases.close();
    B.leases.close();
    ra.ledger.close();
    rb.ledger.close();
    await sa.close();
    await sb.close();
  }
});
