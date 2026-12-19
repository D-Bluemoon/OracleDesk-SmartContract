/**
 * Lease failover chaos (#488): two `Runtime`s over one fake network and one
 * lease, frozen at each submission stage, asserting no trade intent executes
 * twice and none is silently lost. Built on the real live StellarAdapter,
 * real `FileLease`/`PostgresLease` and the in-repo fake RPC.
 *
 * The suite is the acceptance test for #499 (the package compiles) and #544
 * (takeover anchors the sequence and waits out the previous holder's
 * in-flight hash): the scenario table encodes the behaviour those issues
 * must deliver, so several scenarios fail until they land.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";
import { rpc } from "@stellar/stellar-sdk";
import { FenceLostError } from "../../runtime/lease.js";
import type { Task } from "../../runtime/runtime.js";
import type { TransactionJournal } from "../../stellar/journal.js";
import { Rng } from "../../sim/rng.js";
import { FaultPlan } from "../fake-rpc/faults.js";
import { AGENT, blockRealNetwork, startFakeNetwork, type FakeNetwork } from "../fake-rpc/network.js";
import {
  buyerTask,
  tick,
  twoRuntimes,
  type FailoverSide,
  type FailoverSideName,
  type PauseGate,
  type PausePoint,
  type TwoRuntimesOptions,
} from "./helpers.js";

let unblock: () => void;
before(() => {
  unblock = blockRealNetwork();
});
after(() => unblock());

const PG_URL = process.env.AGENTS_PG_TEST_URL;
const pgSkip: string | false = PG_URL ? false : "AGENTS_PG_TEST_URL is not set — the Postgres lease variants (scenarios 1-4) are skipped";
if (!PG_URL) console.log("[failover] AGENTS_PG_TEST_URL is not set: Postgres lease variants (scenarios 1-4) are skipped");

/** LEASE_SEQ_WINDOW: a takeover must consume at least this many sequence numbers. */
const WINDOW = 64n;
/** The seeded run's fault-plan seed; printed with the interleaving on failure. */
const CHAOS_SEED = 488n;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const buys = (net: FakeNetwork) => net.rpc.applied.filter((s) => s.fn === "agent_buy_v2");

/** A waits until `condition`, or fails with what it was waiting for. */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (condition()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A's gate must be hit, or the scenario fails instead of hanging. */
async function reached(gate: PauseGate, point: PausePoint): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      gate.reached,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`pause point ${point} was never reached`)), 15_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The hash A was about to send when it froze. */
async function inflightHash(journal: TransactionJournal): Promise<string> {
  const records = await journal.readAll();
  const sent = [...records].reverse().find((r) => r.stage === "submitting" || r.stage === "submitted");
  assert.ok(sent, "A must have journaled submitting before the pause");
  return sent.hash;
}

let ticks = 0;
const submitErrors: unknown[] = [];
let bEpoch: bigint | undefined;

class Harness {
  readonly interleaving: string[] = [];
  readonly seqs: { at: string; seq: bigint }[] = [];
  readonly cViolations: string[] = [];
  readonly gates: PauseGate[] = [];
  readonly pending: Promise<unknown>[] = [];
  seed: bigint | undefined;

  private constructor(
    readonly net: FakeNetwork,
    readonly leaseKind: "file" | "pg",
    readonly alive: Set<number>,
    readonly sides: { a: FailoverSide; b: FailoverSide },
    readonly leaseName?: string,
  ) {}

  static async create(net: FakeNetwork, leaseKind: "file" | "pg", opts: TwoRuntimesOptions = {}): Promise<Harness> {
    const journals: { a?: TransactionJournal } = {};
    const cViolations: string[] = [];
    const sides = await twoRuntimes(net, leaseKind, {
      ...opts,
      onSend: async (side) => {
        // Invariant (c): B must not send while A's accepted tx is still NOT_FOUND.
        if (side !== "b" || !journals.a) return;
        const records = await journals.a.readAll();
        const inflight = [...records].reverse().find((r) => r.stage === "submitting" || r.stage === "submitted");
        if (!inflight) return;
        if (!net.rpc.submissions.some((s) => s.hash === inflight.hash)) return;
        const res = await new rpc.Server(net.url, { allowHttp: true }).getTransaction(inflight.hash);
        if (res.status === "NOT_FOUND") cViolations.push(`B sent while A's in-flight ${inflight.hash} was still NOT_FOUND`);
      },
    });
    journals.a = sides.a.journal;
    return new Harness(net, leaseKind, sides.alive, { a: sides.a, b: sides.b }, sides.leaseName);
  }

  log(message: string): void {
    this.interleaving.push(message);
  }

  /** Records the account sequence for invariant (d) and returns it. */
  snap(at: string): bigint {
    const seq = this.net.rpc.sequenceOf(AGENT.publicKey());
    this.seqs.push({ at, seq });
    return seq;
  }

  install(side: FailoverSideName, point: PausePoint): PauseGate {
    const gate = this.sides[side].pause.install(point);
    this.gates.push(gate);
    this.log(`${side} pauses at ${point}`);
    return gate;
  }

  track<T>(pending: Promise<T>): Promise<T> {
    this.pending.push(pending);
    pending.catch(() => undefined); // rethrown when the scenario awaits it
    return pending;
  }

  async getTx(hash: string): Promise<{ status: string }> {
    return new rpc.Server(this.net.url, { allowHttp: true }).getTransaction(hash);
  }

  /**
   * Makes A's lease stale enough for a takeover: on the fake clock a dead
   * PID plus a TTL-sized advance for `FileLease`; a real wait past the
   * rounded TTL for `PostgresLease`, whose expiry uses the database clock.
   */
  async expireA(): Promise<void> {
    if (this.leaseKind === "pg") {
      await sleep(1_200);
      this.log("waited past A's Postgres TTL");
      return;
    }
    this.alive.delete(101);
    this.net.rpc.advance(4); // 20 fake seconds, past the 15 s TTL
    this.log("A's PID is dead and the clock is past the TTL");
  }

  /** Invariants (a)-(d), asserted after every scenario. */
  async assertInvariants(): Promise<void> {
    const violations: string[] = [];

    const appliedBuys = this.net.rpc.applied.filter((s) => s.fn.startsWith("agent_buy"));
    if (appliedBuys.length > 1) {
      violations.push(`(a) ${appliedBuys.length} applied buys double the trade intent: ${appliedBuys.map((b) => b.hash).join(", ")}`);
    }

    const journals = [...new Set([this.sides.a.journal, this.sides.b.journal])];
    const records = (await Promise.all(journals.map((j) => j.readAll()))).flat();
    const terminal = new Set(records.filter((r) => ["confirmed", "failed", "fenced"].includes(r.stage)).map((r) => r.id));
    const appliedByHash = new Map<string, number>();
    for (const s of this.net.rpc.submissions) {
      if (s.status !== "SUCCESS") continue;
      appliedByHash.set(s.hash, (appliedByHash.get(s.hash) ?? 0) + 1);
    }
    for (const record of records) {
      if (record.stage !== "submitting" && record.stage !== "submitted") continue;
      const applied = appliedByHash.get(record.hash) ?? 0;
      if (applied > 1) violations.push(`(b) intent ${record.id} applied ${applied} times (${record.hash})`);
      else if (applied === 0 && !terminal.has(record.id)) {
        violations.push(`(b) intent ${record.id} left at ${record.stage} with no applied tx and no fenced/failed record`);
      }
    }

    violations.push(...this.cViolations.map((v) => `(c) ${v}`));

    for (let i = 1; i < this.seqs.length; i++) {
      const prev = this.seqs[i - 1];
      const next = this.seqs[i];
      if (!prev || !next) continue;
      if (next.seq < prev.seq) {
        violations.push(`(d) the account sequence went backwards at ${next.at}: ${prev.seq} (${prev.at}) → ${next.seq}`);
      }
    }

    assert.deepEqual(violations, [], `failover invariants (a)-(d)\n${this.interleaving.join("\n")}`);
  }

  async cleanup(): Promise<void> {
    for (const gate of this.gates) gate.release();
    await Promise.allSettled((["a", "b"] as const).map((side) => this.sides[side].runtime.stop("failover cleanup")));
    await Promise.race([Promise.allSettled(this.pending), sleep(3_000)]);
    for (const side of ["a", "b"] as const) this.sides[side].lease.unref();
    if (this.leaseKind === "pg" && this.leaseName && PG_URL) {
      // Drop the unique row so parallel/repeated runs never see a stale lease.
      const client = new pg.Client({ connectionString: PG_URL });
      try {
        await client.connect();
        await client.query("DELETE FROM agent_leases WHERE name = $1", [this.leaseName]);
      } catch {
        // The table may not exist if acquire never ran; nothing to drop.
      } finally {
        await client.end().catch(() => undefined);
      }
    }
  }
}

interface ScenarioSpec {
  plan?: FaultPlan;
  lease?: "file" | "pg";
  leaseOpts?: TwoRuntimesOptions;
  skip?: string | boolean;
  timeout?: number;
  run: (h: Harness) => Promise<void>;
}

/** One scenario: one fake network, invariants after the run, seed + interleaving on failure. */
function failoverTest(name: string, spec: ScenarioSpec): void {
  const options: { skip?: string | boolean; timeout?: number } = {};
  if (spec.skip !== undefined) options.skip = spec.skip;
  if (spec.timeout !== undefined) options.timeout = spec.timeout;
  test(name, options, async () => {
    const net = await startFakeNetwork({ plan: spec.plan ?? FaultPlan.none() });
    let h: Harness | undefined;
    try {
      h = await Harness.create(net, spec.lease ?? "file", spec.leaseOpts ?? {});
      await spec.run(h);
      h.snap("end");
      await h.assertInvariants();
    } catch (err) {
      console.error(
        `failover "${name}" failed (fault-plan seed: ${h?.seed ?? "none"})\ninterleaving:\n${
          h ? h.interleaving.map((line) => `  ${line}`).join("\n") : "  (harness not created)"
        }`,
      );
      throw err;
    } finally {
      await h?.cleanup();
      await net.stop();
    }
  });
}

// ─── Scenario table (#488) ───────────────────────────────────────────────────

/** 1: A fenced before assert — nothing journaled, one applied buy. */
async function scenario1(h: Harness): Promise<void> {
  const { a, b } = h.sides;
  const gate = h.install("a", "before-assert");
  const aTick = h.track(tick(a.runtime));
  await reached(gate, "before-assert");
  h.log("A frozen before its fence check");
  await h.expireA();
  h.snap("b-acquire");
  const bErr = await h.track(tick(b.runtime));
  assert.equal(bErr, undefined, `B's clean tick must not fail: ${String(bErr)}`);
  assert.equal(buys(h.net).length, 1, "one applied buy, from B");
  assert.equal((await a.journal.readAll()).length, 0, "A journals nothing for the trade");
  gate.release();
  const aErr = await aTick;
  assert.ok(aErr instanceof FenceLostError, `A's assertHeld must throw FenceLostError, got ${String(aErr)}`);
  assert.equal(buys(h.net).length, 1, "A resumed without trading");
}

/** 2: A frozen after assert/noteInflight; its stale send must fail txBAD_SEQ. */
async function scenario2(h: Harness): Promise<void> {
  const { a, b } = h.sides;
  const aGate = h.install("a", "after-assert-before-send");
  const aTick = h.track(tick(a.runtime));
  await reached(aGate, "after-assert-before-send");
  h.log("A frozen after assertHeld/noteInflight, before sendTransaction");
  await h.expireA();
  const bGate = h.install("b", "before-assert");
  const seqBeforeB = h.snap("b-acquire");
  const bTick = h.track(tick(b.runtime));
  await reached(bGate, "before-assert");
  h.log("B holds the lease (takeover + anchor done), frozen before its first buy");
  aGate.release();
  const aErr = await aTick;
  assert.ok(aErr instanceof Error, `A's stale send must fail, got ${String(aErr)}`);
  const aBuy = (await a.journal.readAll()).filter((r) => r.id.includes("agent_buy_v2"));
  const failed = aBuy.find((r) => r.stage === "failed");
  assert.ok(failed, `A must journal its intent as failed, got: ${aBuy.map((r) => r.stage).join(" → ")}`);
  assert.match(failed.detail ?? "", /txBadSeq/i, "A's send failed with txBAD_SEQ");
  bGate.release();
  const bErr = await bTick;
  assert.equal(bErr, undefined, `B's tick must succeed: ${String(bErr)}`);
  const sends = h.net.rpc.requests.filter((r) => r.method === "sendTransaction" && r.fn === "agent_buy_v2");
  assert.equal(sends.length, 2, "A's stale send and B's buy");
  assert.equal(buys(h.net).length, 1, "only B's buy applied");
  const seqAfterB = h.snap("b-done");
  assert.ok(seqAfterB - seqBeforeB >= WINDOW, `B's takeover must consume the sequence anchor (before ${seqBeforeB}, after ${seqAfterB})`);
}

/** 3: A frozen after send with hidden polls; B waits out A's in-flight hash. */
async function scenario3(h: Harness): Promise<void> {
  const { a, b } = h.sides;
  const gate = h.install("a", "after-send-before-poll");
  const aTick = h.track(tick(a.runtime));
  await reached(gate, "after-send-before-poll");
  h.log("A frozen after sendTransaction; its tx applied but NOT_FOUND for 3 polls");
  const aHash = await inflightHash(a.journal);
  assert.ok(h.net.rpc.submissions.some((s) => s.hash === aHash), "A's buy applied");
  await h.expireA();
  const bErr = await h.track(tick(b.runtime));
  assert.equal(bErr, undefined, `B's tick must succeed: ${String(bErr)}`);
  assert.equal(buys(h.net).length, 1, "A's buy is the only applied buy");
  assert.equal((await b.journal.readAll()).filter((r) => r.stage === "submitting").length, 0, "B must not submit a second buy");
  assert.ok(b.log.lines.some((l) => l.event === "BUY_SKIPPED_POSITION"), "B sees the position in its risk inputs");
  const resolved = await h.getTx(aHash);
  assert.notEqual(resolved.status, "NOT_FOUND", "B's takeover must wait for A's in-flight hash to resolve before its tasks ran");
  gate.release();
  const aErr = await aTick;
  assert.equal(aErr, undefined, `A's poll loop completes after release: ${String(aErr)}`);
}

/** 4: A frozen after a lost response; B's takeover finds the applied tx by hash. */
async function scenario4(h: Harness): Promise<void> {
  const { a, b } = h.sides;
  const gate = h.install("a", "after-send-before-poll");
  const aTick = h.track(tick(a.runtime));
  await reached(gate, "after-send-before-poll");
  h.log("A frozen after a reset-after-accept send; the tx applied without a response");
  const aHash = await inflightHash(a.journal);
  assert.ok(h.net.rpc.submissions.some((s) => s.hash === aHash), "the reset-after-accept tx applied");
  await h.expireA();
  const seqBeforeB = h.snap("b-acquire");
  const bErr = await h.track(tick(b.runtime));
  assert.equal(bErr, undefined, `B's tick must succeed: ${String(bErr)}`);
  assert.equal(buys(h.net).length, 1, "one applied buy");
  assert.ok(b.log.lines.some((l) => l.event === "BUY_SKIPPED_POSITION"), "B's risk inputs count A's position");
  assert.equal((await b.journal.readAll()).filter((r) => r.stage === "submitting").length, 0, "B does not resubmit");
  const aMid = await a.journal.readAll();
  assert.ok(!aMid.some((r) => r.stage === "confirmed"), "A has not learned the outcome while frozen");
  const seqAfterB = h.snap("b-done");
  assert.ok(seqAfterB - seqBeforeB >= WINDOW, `B's takeover resolves the previous in-flight hash first (anchor: before ${seqBeforeB}, after ${seqAfterB})`);
  gate.release();
  const aErr = await aTick;
  assert.equal(aErr, undefined, `A resolves its intent after release: ${String(aErr)}`);
  const aEnd = (await a.journal.readAll()).filter((r) => r.id.includes("agent_buy_v2"));
  assert.equal(
    aEnd.filter((r) => r.stage === "confirmed").length,
    1,
    `A's intent resolves to exactly one confirmed record, got: ${aEnd.map((r) => r.stage).join(" → ")}`,
  );
}

/** 5: A frozen after confirm, before the journal record; B does not resubmit. */
async function scenario5(h: Harness): Promise<void> {
  const { a, b } = h.sides;
  const gate = h.install("a", "after-confirm-before-journal");
  const aTick = h.track(tick(a.runtime));
  await reached(gate, "after-confirm-before-journal");
  h.log("A frozen after its tx confirmed, before the journal record");
  const aHash = await inflightHash(a.journal);
  assert.ok(h.net.rpc.submissions.some((s) => s.hash === aHash), "A's buy applied");
  await h.expireA();
  const bErr = await h.track(tick(b.runtime));
  assert.equal(bErr, undefined, `B's tick must succeed: ${String(bErr)}`);
  assert.equal(buys(h.net).length, 1, "one applied buy");
  assert.ok(b.log.lines.some((l) => l.event === "BUY_SKIPPED_POSITION"), "position counted once in B's risk inputs");
  assert.equal((await b.journal.readAll()).filter((r) => r.stage === "submitting").length, 0, "B does not resubmit");
  const aMid = (await a.journal.readAll()).filter((r) => r.id.includes("agent_buy_v2"));
  assert.ok(
    aMid.some((r) => r.stage === "submitted") && !aMid.some((r) => r.stage === "confirmed"),
    `A's intent is submitted but not yet journaled confirmed, got: ${aMid.map((r) => r.stage).join(" → ")}`,
  );
  gate.release();
  const aErr = await aTick;
  assert.equal(aErr, undefined, `A completes after release: ${String(aErr)}`);
  const aEnd = (await a.journal.readAll()).filter((r) => r.id.includes("agent_buy_v2"));
  assert.equal(aEnd.filter((r) => r.stage === "confirmed").length, 1, "exactly one confirmed record for A's intent");
}

// ─── The tests ───────────────────────────────────────────────────────────────

failoverTest("scenario 1 (file): A is fenced before assert, one applied buy", {
  timeout: 30_000,
  run: scenario1,
});

failoverTest("scenario 2 (file): A's stale send fails txBAD_SEQ and journals failed", {
  timeout: 30_000,
  run: scenario2,
});

failoverTest("scenario 3 (file): B waits out A's hidden in-flight tx and does not buy again", {
  timeout: 30_000,
  plan: FaultPlan.script([{ method: "sendTransaction", fn: "agent_buy_v2", fault: { kind: "not-found", polls: 3 } }]),
  run: scenario3,
});

failoverTest("scenario 4 (file): B's takeover finds the reset tx; A's intent resolves once", {
  timeout: 30_000,
  plan: FaultPlan.script([{ method: "sendTransaction", fn: "agent_buy_v2", fault: { kind: "reset-after-accept" } }]),
  run: scenario4,
});

failoverTest("scenario 5 (file): A dies after confirm; B does not resubmit", {
  timeout: 30_000,
  run: scenario5,
});

failoverTest("scenario 6 (file): a clean handover increments the epoch by exactly 1", {
  timeout: 30_000,
  leaseOpts: {
    taskFor: () => ({
      name: "noop",
      mode: "live",
      intervalMs: 1,
      run: async (ctx) => {
        bEpoch = ctx.fence?.epoch;
      },
    }),
  },
  run: async (h) => {
    const { a } = h.sides;
    bEpoch = undefined;
    // A releases cleanly: release must not throw and must free the lock.
    await a.lease.acquire();
    assert.equal(a.lease.current()?.epoch, 1n, "A holds epoch 1");
    await a.lease.release();
    h.log("A released cleanly");

    // A re-acquires and dies without releasing; B's takeover increments the
    // epoch by exactly 1 (1 → 2). The #544 anchor then finishes within one
    // ledger (`LEASE_SEQ_WINDOW` consumed, clock advances by at most one).
    await a.lease.acquire();
    const aEpoch = a.lease.current()?.epoch;
    assert.equal(aEpoch, 1n, "A holds epoch 1 on the fresh record");
    h.snap("a-acquired");
    await h.expireA();
    const seqBefore = h.net.rpc.sequenceOf(AGENT.publicKey());
    const clockBefore = h.net.rpc.clock.sequence;
    const bErr = await h.track(tick(h.sides.b.runtime));
    assert.equal(bErr, undefined, `B's tick must succeed: ${String(bErr)}`);
    const seqAfter = h.net.rpc.sequenceOf(AGENT.publicKey());
    const clockAfter = h.net.rpc.clock.sequence;
    assert.equal(bEpoch, (aEpoch ?? 0n) + 1n, `B's epoch must be A's + 1, got ${String(bEpoch)}`);
    assert.ok(seqAfter - seqBefore >= WINDOW, `the takeover consumed the sequence anchor (before ${seqBefore}, after ${seqAfter})`);
    assert.ok(clockAfter - clockBefore <= 1, `no anchor wait beyond one ledger (${clockBefore} → ${clockAfter})`);
    await a.lease.release();
    h.log("A released cleanly after B took over");
  },
});

failoverTest("scenario 7 (file): concurrent acquire has exactly one winner", {
  timeout: 30_000,
  run: async (h) => {
    const results = await Promise.allSettled([h.sides.a.lease.acquire(), h.sides.b.lease.acquire()]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(won.length, 1, `exactly one acquire wins, got: ${results.map((r) => r.status).join(", ")}`);
    assert.equal(lost.length, 1);
    const reason = lost[0]?.reason;
    assert.ok(reason instanceof Error, `the loser rejects with an error, got: ${String(reason)}`);
    assert.equal(reason.name, "LeaseHeldError");
    h.log(`concurrent acquire settled: ${results.map((r) => r.status).join(", ")}`);
  },
});

failoverTest("scenario 8 (file): a lost heartbeat aborts the next submit with FenceLostError", {
  timeout: 30_000,
  plan: FaultPlan.script([{ method: "sendTransaction", fn: "agent_buy_v2", fault: { kind: "latency", ms: 300 } }]),
  leaseOpts: {
    taskFor: (adapter, side, net): Task => {
      if (side === "b") return { name: "noop", mode: "live", intervalMs: 1, run: async () => {} };
      const outcome = { tag: "Yes" as const, values: undefined as void };
      return {
        name: "buyer",
        mode: "live",
        intervalMs: 1,
        run: async (ctx) => {
          try {
            await ctx.submit(
              () =>
                adapter.agentBuyV2({
                  market_id: net.market.id,
                  outcome,
                  collateral_in: 100_000_000n,
                  min_shares_out: 0n,
                  limit_price_bps: 9_000,
                  deadline: BigInt(net.rpc.clock.closeTime + 600),
                }),
              `buy:${net.market.id}`,
            );
          } catch (err) {
            submitErrors.push(err);
          }
          try {
            await ctx.submit(async () => "probed", "probe");
          } catch (err) {
            submitErrors.push(err);
          }
        },
      };
    },
  },
  run: async (h) => {
    const { a, b } = h.sides;
    submitErrors.length = 0;
    const aRun = h.track(a.runtime.start());
    await waitFor(() => a.runtime.inFlightCount > 0, "A's first submission");
    h.log("A is mid-submission");
    await h.expireA();
    const bRun = h.track(b.runtime.start());
    await waitFor(() => b.lease.current() !== undefined, "B to acquire the lease");
    h.log("B holds the lease");
    await a.lease.heartbeat();
    h.log("A's heartbeat saw B's token");
    await aRun;
    await b.runtime.stop("scenario 8 done");
    await bRun;
    assert.ok(a.log.lines.some((l) => l.event === "LEASE_LOST"), "onLost fired");
    assert.equal(a.runtime.exitCode, 1, "a lost lease stops the runtime with exit 1");
    // assertAlive's lease check runs before the mutex; its FenceLostError
    // carries the synthetic {name: "lease"} fence, unlike a lease.assertHeld miss.
    assert.ok(
      submitErrors.some((err) => err instanceof FenceLostError && err.fence.name === "lease"),
      `A's next submit must throw FenceLostError before the mutex, got: ${submitErrors
        .map((e) => (e instanceof Error ? `${e.name}(${e instanceof FenceLostError ? e.fence.name : ""})` : String(e)))
        .join(", ")}`,
    );
  },
});

failoverTest("scenario 4 (shared journal): interleaved appends stay parseable with one confirmed", {
  timeout: 30_000,
  plan: FaultPlan.script([{ method: "sendTransaction", fn: "agent_buy_v2", fault: { kind: "reset-after-accept" } }]),
  leaseOpts: { sharedJournal: true },
  run: async (h) => {
    await scenario4(h);
    assert.equal(h.sides.a.journal, h.sides.b.journal, "both sides append to the same journal");
    const records = await h.sides.a.journal.readAll();
    assert.equal(
      records.filter((r) => r.id.includes("agent_buy_v2") && r.stage === "confirmed").length,
      1,
      "the shared journal shows exactly one confirmed record for the intent",
    );
  },
});

// ─── Seeded chaos ────────────────────────────────────────────────────────────

failoverTest("a seeded chaos run keeps the invariants across a random holder kill", {
  timeout: 60_000,
  plan: FaultPlan.chaos(CHAOS_SEED),
  leaseOpts: {
    taskFor: (adapter, side, net) => {
      const inner = buyerTask(net, adapter);
      return {
        ...inner,
        run: async (ctx) => {
          ticks += 1;
          await inner.run(ctx);
        },
      };
    },
  },
  run: async (h) => {
    h.seed = CHAOS_SEED;
    ticks = 0;
    const rng = new Rng(CHAOS_SEED).fork("failover-chaos");
    const killTick = 10 + rng.int(10);
    h.snap("start");
    const aRun = h.track(h.sides.a.runtime.start());
    let killed = false;
    let bRun: Promise<void> | undefined;
    const startedAt = process.hrtime.bigint();
    const timedOut = () => Number(process.hrtime.bigint() - startedAt) / 1e6 > 45_000;
    while (ticks < 50 && !timedOut()) {
      if (!killed && ticks >= killTick) {
        await h.expireA();
        h.log(`killed A at tick ${ticks}`);
        bRun = h.track(h.sides.b.runtime.start());
        killed = true;
      }
      await sleep(20);
    }
    assert.ok(killed, `the seeded kill at tick ${killTick} happened (ticks: ${ticks})`);
    assert.ok(ticks >= 50, `50 ticks completed, got ${ticks}`);
    h.snap("end");
    await h.sides.a.runtime.stop("chaos run done");
    await h.sides.b.runtime.stop("chaos run done");
    await Promise.allSettled([aRun, bRun]);
    h.log(`chaos run finished after ${ticks} ticks`);
  },
});

// ─── Postgres variants (AGENTS_PG_TEST_URL) ──────────────────────────────────

failoverTest("scenario 1 (pg): A fenced before assert against PostgresLease", {
  lease: "pg",
  skip: pgSkip,
  timeout: 60_000,
  leaseOpts: { pgUrl: PG_URL },
  run: scenario1,
});

failoverTest("scenario 2 (pg): A's stale send fails txBAD_SEQ against PostgresLease", {
  lease: "pg",
  skip: pgSkip,
  timeout: 60_000,
  leaseOpts: { pgUrl: PG_URL },
  run: scenario2,
});

failoverTest("scenario 3 (pg): B waits out A's hidden in-flight tx against PostgresLease", {
  lease: "pg",
  skip: pgSkip,
  timeout: 60_000,
  plan: FaultPlan.script([{ method: "sendTransaction", fn: "agent_buy_v2", fault: { kind: "not-found", polls: 3 } }]),
  leaseOpts: { pgUrl: PG_URL },
  run: scenario3,
});

failoverTest("scenario 4 (pg): B's takeover finds the reset tx against PostgresLease", {
  lease: "pg",
  skip: pgSkip,
  timeout: 60_000,
  plan: FaultPlan.script([{ method: "sendTransaction", fn: "agent_buy_v2", fault: { kind: "reset-after-accept" } }]),
  leaseOpts: { pgUrl: PG_URL },
  run: scenario4,
});
