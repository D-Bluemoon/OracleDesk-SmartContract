/**
 * Shared wiring for the chaos suite (#106): runs the real runtime tasks
 * (runtime/tasks/*) with the real live StellarAdapter against the fake RPC.
 * The failover helpers (#488) build two contending runtimes over one lease.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rpc } from "@stellar/stellar-sdk";
import { LocalTraceStore } from "../../core/trace.js";
import type { MarketSignal } from "../../core/strategy.js";
import { FileLease, NoLease, type FencedLease } from "../../runtime/lease.js";
import { PostgresLease } from "../../runtime/lease-pg.js";
import type { Logger } from "../../runtime/log.js";
import { Runtime, type RuntimeOptions, type Task } from "../../runtime/runtime.js";
import { MemoryStateStore } from "../../runtime/state.js";
import { makerTask } from "../../runtime/tasks/maker.js";
import { TRACES, type PendingTrace } from "../../runtime/tasks/traces.js";
import { TRADES, traderTask } from "../../runtime/tasks/trader.js";
import { StellarAdapter } from "../../stellar/adapter.js";
import { TransactionJournal } from "../../stellar/journal.js";
import { AGENT, NETWORK_PASSPHRASE, type FakeNetwork } from "../fake-rpc/network.js";

/**
 * The separate transaction-lifecycle issue (adapter retries, idempotent
 * submission, journaling of ambiguous outcomes). Tests that need its fixes
 * are marked TODO with this link.
 */
export const LIFECYCLE_ISSUE = "https://github.com/OracleDesk/OracleDesk-SmartContract/issues?q=is%3Aissue+transaction+lifecycle";

export function quietLog(): Logger & { lines: { level: string; event: string; fields?: Record<string, unknown> }[] } {
  const lines: { level: string; event: string; fields?: Record<string, unknown> }[] = [];
  const at = (level: string) => (event: string, fields?: Record<string, unknown>) => void lines.push({ level, event, fields });
  return { lines, info: at("info"), warn: at("warn"), error: at("error") };
}

export async function traceDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "chaos-traces-"));
}

/** The trader task against the seeded market, priced 40% YES vs a 60% fair value. */
export async function traderFor(net: FakeNetwork, intervalMs = 1): Promise<Task> {
  const m = net.market;
  return traderTask(
    {
      adapter: net.adapter(),
      traceStore: new LocalTraceStore(await traceDir()),
      candidates: async () => [
        { market: { marketId: Number(m.id), question: "chaos", yesBps: 4000, closeTime: Number(m.closeTime) }, fairValueBps: 6000 },
      ],
      treasury: net.deployments.contracts.treasury,
      minEdgeBps: 500,
      tradeSizeStroops: 100_000_000n,
      slippageBps: 50n,
      deadlineSecs: 60,
      nowSecs: () => net.rpc.clock.closeTime,
    },
    { intervalMs },
  );
}

const SIGNAL: MarketSignal = {
  summary: "chaos fixture signal",
  proposedQuestion: "Will the chaos suite stay deterministic?",
  fairValueBps: 7500,
  source: "chaos",
  observedAt: 1_700_000_000,
};

export async function makerFor(net: FakeNetwork, intervalMs = 1): Promise<Task> {
  return makerTask(
    {
      adapter: net.adapter(),
      traceStore: new LocalTraceStore(await traceDir()),
      signals: { name: "chaos", poll: async () => [SIGNAL] },
      confidenceThresholdBps: 1000,
      defaultSeedStroops: 1_500_000_000n,
      closeInSecs: 3600,
    },
    { intervalMs },
  );
}

export function runtimeFor(net: FakeNetwork, task: Task, opts: { maxConsecutiveFailures?: number; state?: MemoryStateStore } = {}) {
  const state = opts.state ?? new MemoryStateStore();
  const log = quietLog();
  const runtime = new Runtime({
    tasks: [task],
    state,
    lease: new NoLease(),
    shutdownGraceMs: 5_000,
    maxConsecutiveFailures: opts.maxConsecutiveFailures ?? 3,
    failureWindowMs: 60_000,
    maxFailuresInWindow: 100,
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    log,
    // The fake ledger clock is the only clock the agent sees.
    now: () => net.rpc.clock.closeTime * 1000,
    random: () => 0.5,
  });
  return { runtime, state, log };
}

/** One `runOnce()` tick; returns its error instead of throwing. */
export async function tick(runtime: Runtime): Promise<unknown> {
  try {
    await runtime.runOnce();
    return undefined;
  } catch (err) {
    return err;
  }
}

/**
 * The trade/trace invariant: every buy that executed on chain has either a
 * published trace or a pending trace in the journal. Returns the violations.
 */
export function tracelessTrades(net: FakeNetwork, state: MemoryStateStore): string[] {
  const buys = net.rpc.applied.filter((s) => s.fn === "agent_buy_v2" || s.fn === "agent_buy");
  const published = net.rpc.applied.filter((s) => s.fn === "publish_trace").map((s) => s.args.market_id);
  const pending = [...state.entries<PendingTrace>(TRACES)].filter(([, t]) => t.status === "pending").map(([, t]) => t.marketId);
  const covered = [...published, ...pending].map(String);
  const violations: string[] = [];
  let used = 0;
  for (const b of buys) {
    const idx = covered.indexOf(String(b.args.market_id), used);
    if (idx === -1) violations.push(`buy ${b.hash} on market ${String(b.args.market_id)} has no published or journaled trace`);
    else used = idx + 1;
  }
  return violations;
}

export function tradeJournal(state: MemoryStateStore): { key: string; status: string }[] {
  return [...state.entries<{ status: string }>(TRADES)].map(([key, v]) => ({ key, status: v.status }));
}

// ─── Failover suite (#488) ───────────────────────────────────────────────────

/** The submission stages a failover test can freeze a runtime at. */
export type PausePoint = "before-assert" | "after-assert-before-send" | "after-send-before-poll" | "after-confirm-before-journal";

export interface PauseGate {
  /** Resolves once the test releases the frozen submission. */
  reached: Promise<void>;
  release: () => void;
}

export type FailoverSideName = "a" | "b";

/** A `FencedLease` that also exposes the heartbeat/unref hooks the tests drive directly. */
export interface PausableLease extends FencedLease {
  heartbeat(): Promise<void>;
  unref(): void;
}

function wrapServer(server: rpc.Server, at: (point: PausePoint) => Promise<void>, onSend?: () => Promise<void>): rpc.Server {
  return new Proxy(server, {
    get(target, prop) {
      if (prop === "sendTransaction") {
        const send = target.sendTransaction.bind(target);
        return async (...args: Parameters<typeof send>) => {
          await at("after-assert-before-send");
          await onSend?.();
          try {
            return await send(...args);
          } finally {
            await at("after-send-before-poll");
          }
        };
      }
      if (prop === "getTransaction") {
        const get = target.getTransaction.bind(target);
        return async (...args: Parameters<typeof get>) => {
          const result = await get(...args);
          if (result.status !== "NOT_FOUND") await at("after-confirm-before-journal");
          return result;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/**
 * Wraps a live StellarAdapter so a test can freeze a submission at a named
 * {@link PausePoint}. `before-assert` pauses the lease's `assertHeld` (via
 * {@link pausable.wrapLease}, which the runtime is built with); the other
 * three pause around the adapter's `rpcServer()` calls — before
 * `sendTransaction` (after `assertHeld` and `noteInflight`, the critical
 * window), after `sendTransaction` and before the first poll, and after a
 * final `getTransaction` before the journal sees `confirmed`.
 */
export function pausable(adapter: StellarAdapter, onSend?: () => Promise<void>) {
  const gates = new Map<PausePoint, PauseGate>();
  const at = (point: PausePoint): Promise<void> => gates.get(point)?.reached ?? Promise.resolve();
  const install = (point: PausePoint): PauseGate => {
    let release: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    const gate = { reached, release };
    gates.set(point, gate);
    return gate;
  };

  // Methods stay unbound so `this` is the proxy and internal `this.rpcServer()`
  // calls hit the gate; data properties resolve straight off the target.
  const wrapped = new Proxy(adapter, {
    get(target, prop, receiver) {
      if (prop === "rpcServer") return () => wrapServer(target.rpcServer(), at, onSend);
      return Reflect.get(target, prop, receiver);
    },
  });

  const wrapLease = (lease: FencedLease): PausableLease => {
    const gated = {
      acquire: () => lease.acquire(),
      release: () => lease.release(),
      current: () => lease.current(),
      assertHeld: async (f: Parameters<FencedLease["assertHeld"]>[0]) => {
        await at("before-assert");
        await lease.assertHeld(f);
      },
      noteInflight: (f: Parameters<FencedLease["noteInflight"]>[0], hash: string | null) => lease.noteInflight(f, hash),
      get onLost() {
        return lease.onLost;
      },
      set onLost(fn: typeof lease.onLost) {
        lease.onLost = fn;
      },
      heartbeat: async () => {
        await (lease as { heartbeat?: () => Promise<void> }).heartbeat?.();
      },
      unref: () => (lease as { unref?: () => void }).unref?.(),
      lastAcquire: () => (lease as { lastAcquire?: () => unknown }).lastAcquire?.(),
    };
    return gated as PausableLease;
  };

  return { adapter: wrapped, install, wrapLease };
}

export type PausableAdapter = ReturnType<typeof pausable>;

/**
 * The failover suite's task: reads the modelled on-chain position as its
 * risk input and only buys while flat, so a takeover can never double the
 * position. Every tick still runs a read through the adapter, so fault plans
 * keep firing after the first fill.
 */
export function buyerTask(net: FakeNetwork, adapter: StellarAdapter): Task {
  const outcome = { tag: "Yes" as const, values: undefined as void };
  return {
    name: "buyer",
    mode: "live",
    intervalMs: 1,
    run: async (ctx) => {
      await ctx.submit(async () => {
        const quoted = await adapter.quoteBuy({ market_id: net.market.id, outcome, collateral_in: 100_000_000n });
        const position = net.rpc.state.positions[`${net.market.id}:Yes`] ?? 0n;
        if (position > 0n) {
          ctx.log.info("BUY_SKIPPED_POSITION", { market: net.market.id, position: position.toString(), quoted: quoted.toString() });
          return;
        }
        return adapter.agentBuyV2({
          market_id: net.market.id,
          outcome,
          collateral_in: 100_000_000n,
          min_shares_out: 0n,
          limit_price_bps: 9_000,
          deadline: BigInt(net.rpc.clock.closeTime + 600),
        });
      }, `buy:${net.market.id}`);
    },
  };
}

export interface TwoRuntimesOptions {
  /** Postgres connection string; required for `lease: "pg"`. */
  pgUrl?: string;
  /** Shared `agent_leases.name`; defaults to one `failover-${uuid}` per pair. */
  leaseName?: string;
  /** One journal shared by both runtimes (the "shared disk" case). */
  sharedJournal?: boolean;
  /** Replaces the default {@link buyerTask} on both sides. */
  taskFor?: (adapter: StellarAdapter, side: FailoverSideName, net: FakeNetwork) => Task;
  /** Awaited before each side's `sendTransaction`; invariant hooks only. */
  onSend?: (side: FailoverSideName) => Promise<void>;
}

export interface FailoverSide {
  runtime: Runtime;
  state: MemoryStateStore;
  log: ReturnType<typeof quietLog>;
  journal: TransactionJournal;
  lease: PausableLease;
  pause: PausableAdapter;
  adapter: StellarAdapter;
}

/**
 * #544's takeover protocol (sequence anchor + previous in-flight wait). The
 * module does not exist until that issue lands, so it is loaded optionally:
 * scenarios that need it fail until then instead of the file not loading.
 */
async function loadTakeover(): Promise<{ resolveTakeover: (acq: unknown, deps: unknown) => Promise<unknown> } | undefined> {
  const spec: string = "../../runtime/takeover.js";
  try {
    return (await import(spec)) as { resolveTakeover: (acq: unknown, deps: unknown) => Promise<unknown> };
  } catch {
    return undefined;
  }
}

/**
 * Two `Runtime`s contending for one lease over one fake network: separate
 * `MemoryStateStore`s and journals (or one shared journal), distinct fake
 * PIDs on one `FileLease` path, or one shared `PostgresLease` name so both
 * sides fight over the same row. Each side's lease is wrapped with its own
 * {@link pausable} gates; the adapters record their in-flight hash against
 * the raw lease so a takeover can wait on it (#499/#544). Returns the
 * shared `alive` PID set tests "kill" from, and the PG `leaseName` for
 * row cleanup.
 */
export async function twoRuntimes(
  net: FakeNetwork,
  lease: "file" | "pg",
  opts: TwoRuntimesOptions = {},
): Promise<{ a: FailoverSide; b: FailoverSide; alive: Set<number>; leaseName?: string }> {
  if (lease === "pg" && !opts.pgUrl) throw new Error('twoRuntimes(net, "pg") requires a pgUrl (AGENTS_PG_TEST_URL)');
  const dir = await mkdtemp(join(tmpdir(), "failover-"));
  const alive = new Set<number>([101, 202]);
  // One name for both sides: they must contend for the same row.
  const leaseName = opts.leaseName ?? `failover-${randomUUID()}`;
  const takeover = await loadTakeover();
  const shared = opts.sharedJournal ? new TransactionJournal(join(dir, "journal.jsonl")) : undefined;

  const build = async (side: FailoverSideName): Promise<FailoverSide> => {
    const state = new MemoryStateStore();
    const log = quietLog();
    const journal = shared ?? new TransactionJournal(join(dir, `${side}.jsonl`));
    const raw: FencedLease =
      lease === "pg"
        ? new PostgresLease({ connectionString: opts.pgUrl as string, ttlMs: 1_000, heartbeatMs: 30_000, name: leaseName })
        : new FileLease(join(dir, "agent.lock"), {
            ttlMs: 15_000,
            heartbeatMs: 5_000,
            pid: side === "a" ? 101 : 202,
            host: "h",
            now: () => net.rpc.clock.closeTime * 1000,
            isAlive: (pid) => alive.has(pid),
            bootTime: () => 0,
          });
    const adapter = new StellarAdapter({
      mode: "live",
      agentSecret: AGENT.secret(),
      networkPassphrase: NETWORK_PASSPHRASE,
      rpcUrl: net.url,
      deployments: net.deployments,
      journal,
      task: side,
      state,
      fence: raw,
    });
    const pause = pausable(adapter, async () => {
      await opts.onSend?.(side);
    });
    const fenced = pause.wrapLease(raw);
    const task = opts.taskFor ? opts.taskFor(pause.adapter, side, net) : buyerTask(net, pause.adapter);
    const onAcquired = takeover
      ? async (acq: unknown) => {
          await takeover.resolveTakeover(acq, {
            server: new rpc.Server(net.url, { allowHttp: true }),
            networkPassphrase: NETWORK_PASSPHRASE,
            signerSecret: AGENT.secret(),
            source: AGENT.publicKey(),
            window: 64,
            pollMs: 100,
            maxWaitMs: 5_000,
            log,
          });
        }
      : undefined;
    const runtimeOpts: RuntimeOptions & { onAcquired?: (acq: unknown) => Promise<void> } = {
      tasks: [task],
      state,
      lease: fenced,
      shutdownGraceMs: 5_000,
      maxConsecutiveFailures: 100,
      failureWindowMs: 60_000,
      maxFailuresInWindow: 1_000,
      backoffBaseMs: 1,
      backoffMaxMs: 1,
      log,
      // The fake ledger clock is the only clock the agent sees.
      now: () => net.rpc.clock.closeTime * 1000,
      random: () => 0.5,
      ...(onAcquired && { onAcquired }),
    };
    return { runtime: new Runtime(runtimeOpts), state, log, journal, lease: fenced, pause, adapter: pause.adapter };
  };

  const a = await build("a");
  const b = await build("b");
  return { a, b, alive, ...(lease === "pg" && { leaseName }) };
}
