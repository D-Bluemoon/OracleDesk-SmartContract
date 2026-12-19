import assert from "node:assert/strict";
import test from "node:test";
import { publishPendingTraces, recordPendingTrace, TRACES, type PendingTrace } from "./traces.js";
import { MemoryStateStore } from "../state.js";
import type { TaskContext } from "../runtime.js";
import { KilledError } from "../kill-switch.js";
import { NotSubmittedError } from "../../stellar/adapter.js";

function fakeCtx(start = 1_000_000) {
  const state = new MemoryStateStore();
  const logs: Array<[string, string, unknown?]> = [];
  let now = start;
  const ctx = {
    signal: new AbortController().signal,
    state,
    submit: <T>(fn: () => Promise<T>) => fn(),
    log: {
      info: (event: string, data?: unknown) => logs.push(["info", event, data]),
      warn: (event: string, data?: unknown) => logs.push(["warn", event, data]),
      error: (event: string, data?: unknown) => logs.push(["error", event, data]),
    },
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  } as unknown as TaskContext & { advance: (ms: number) => void };
  return { ctx, state, logs };
}

const entry = (state: MemoryStateStore, marketId: bigint, action: string, hash: string) =>
  state.get<PendingTrace>(TRACES, `${marketId}:${action}:${hash}`);

test("a trace the registry rejects terminally is dropped, not retried (#322)", async () => {
  const { ctx, state, logs } = fakeCtx();
  recordPendingTrace(ctx, { marketId: 1n, action: "buy", traceHash: "ab".repeat(32), cid: "ipfs://t" });
  let calls = 0;
  const adapter = {
    agent: "GAGENT",
    publishTrace: async () => {
      calls += 1;
      throw new Error("HostError: Error(Contract, #3050)");
    },
  };
  await publishPendingTraces(adapter as never, ctx);
  const t = entry(state, 1n, "buy", "ab".repeat(32));
  assert.equal(t?.status, "rejected");
  assert.equal(t?.rejection, "MarketClosed");
  assert.ok(logs.some(([, e]) => e === "TRACE_REJECTED"));
  await publishPendingTraces(adapter as never, ctx);
  assert.equal(calls, 1);
  assert.equal(TRACES, "traces");
});

test("#482: a transient failure no longer throws; other traces still publish", async () => {
  const { ctx, state } = fakeCtx();
  recordPendingTrace(ctx, { marketId: 1n, action: "buy", traceHash: "aa".repeat(32), cid: "ipfs://a" });
  recordPendingTrace(ctx, { marketId: 2n, action: "buy", traceHash: "bb".repeat(32), cid: "ipfs://b" });
  const published: string[] = [];
  const adapter = {
    agent: "GAGENT",
    publishTrace: async (a: { trace_hash: Buffer }) => {
      if (a.trace_hash.toString("hex") === "aa".repeat(32)) throw new Error("timeout");
      published.push(a.trace_hash.toString("hex"));
      return { dryRun: false, value: 7n };
    },
  };
  const report = await publishPendingTraces(adapter as never, ctx);
  assert.deepEqual(report.published, [`2:buy:${"bb".repeat(32)}`]);
  assert.deepEqual(report.failed, [`1:buy:${"aa".repeat(32)}`]);
  assert.equal(entry(state, 1n, "buy", "aa".repeat(32))?.status, "pending");
  assert.equal(entry(state, 1n, "buy", "aa".repeat(32))?.attempts, 1);
  assert.equal(entry(state, 2n, "buy", "bb".repeat(32))?.status, "published");
  assert.ok(published.length === 1);
});

test("#482: a failed trace is skipped until nextAttemptAt, then retried", async () => {
  const { ctx, state } = fakeCtx();
  recordPendingTrace(ctx, { marketId: 1n, action: "buy", traceHash: "cc".repeat(32), cid: "ipfs://t" });
  let calls = 0;
  const adapter = {
    agent: "GAGENT",
    publishTrace: async () => {
      calls += 1;
      if (calls === 1) throw new NotSubmittedError("sim failed");
      return { dryRun: false, value: 1n };
    },
  };
  const opts = { backoffBaseMs: 1_000, backoffMaxMs: 60_000 };
  await publishPendingTraces(adapter as never, ctx, opts);
  assert.equal(calls, 1);
  // Still inside the backoff window: deferred, no submit.
  const report = await publishPendingTraces(adapter as never, ctx, opts);
  assert.deepEqual(report.deferred, [`1:buy:${"cc".repeat(32)}`]);
  assert.equal(calls, 1);
  ctx.advance(1_001);
  await publishPendingTraces(adapter as never, ctx, opts);
  assert.equal(calls, 2);
  assert.equal(entry(state, 1n, "buy", "cc".repeat(32))?.status, "published");
});

test("#482: backoff doubles per attempt and is capped", async () => {
  const { ctx, state } = fakeCtx();
  recordPendingTrace(ctx, { marketId: 1n, action: "buy", traceHash: "dd".repeat(32), cid: "ipfs://t" });
  const adapter = { agent: "GAGENT", publishTrace: async () => { throw new Error("boom"); } };
  const opts = { backoffBaseMs: 1_000, backoffMaxMs: 5_000 };
  const t0 = ctx.now();
  await publishPendingTraces(adapter as never, ctx, opts);
  assert.equal(entry(state, 1n, "buy", "dd".repeat(32))?.nextAttemptAt, t0 + 1_000);
  ctx.advance(1_000);
  await publishPendingTraces(adapter as never, ctx, opts);
  assert.equal(entry(state, 1n, "buy", "dd".repeat(32))?.nextAttemptAt, t0 + 1_000 + 2_000);
  ctx.advance(2_000);
  await publishPendingTraces(adapter as never, ctx, opts);
  assert.equal(entry(state, 1n, "buy", "dd".repeat(32))?.nextAttemptAt, t0 + 3_000 + 4_000);
  ctx.advance(4_000);
  await publishPendingTraces(adapter as never, ctx, opts);
  // 16_000 would exceed the 5_000 cap.
  assert.equal(entry(state, 1n, "buy", "dd".repeat(32))?.nextAttemptAt, t0 + 7_000 + 5_000);
});

test("#482: after maxAttempts the trace is dead and TRACE_DEAD is logged at error", async () => {
  const { ctx, state, logs } = fakeCtx();
  recordPendingTrace(ctx, { marketId: 1n, action: "buy", traceHash: "ee".repeat(32), cid: "ipfs://t" });
  const adapter = { agent: "GAGENT", publishTrace: async () => { throw new Error("boom"); } };
  const opts = { maxAttempts: 2, backoffBaseMs: 1, backoffMaxMs: 5 };
  await publishPendingTraces(adapter as never, ctx, opts);
  ctx.advance(10);
  const report = await publishPendingTraces(adapter as never, ctx, opts);
  assert.deepEqual(report.dead, [`1:buy:${"ee".repeat(32)}`]);
  const t = entry(state, 1n, "buy", "ee".repeat(32));
  assert.equal(t?.status, "dead");
  assert.equal(t?.attempts, 2);
  assert.ok(t?.lastError?.includes("boom"));
  assert.ok(logs.some(([lvl, e]) => lvl === "error" && e === "TRACE_DEAD"));
  // Dead traces are never retried.
  await publishPendingTraces(adapter as never, ctx, opts);
  assert.equal(t?.attempts, 2);
});

test("#482: Error(Contract, #3030) marks the trace rejected with CidTooLong", async () => {
  const { ctx, state, logs } = fakeCtx();
  recordPendingTrace(ctx, { marketId: 1n, action: "create_market", traceHash: "ff".repeat(32), cid: "ipfs://t" });
  const adapter = {
    agent: "GAGENT",
    publishTrace: async () => {
      throw new Error("simulation failed: Error(Contract, #3030)");
    },
  };
  const report = await publishPendingTraces(adapter as never, ctx);
  assert.deepEqual(report.published, []);
  const t = entry(state, 1n, "create_market", "ff".repeat(32));
  assert.equal(t?.status, "rejected");
  assert.equal(t?.rejection, "CidTooLong");
  assert.ok(logs.some(([, e]) => e === "TRACE_REJECTED"));
});

test("#482: { only } publishes just that trace and ignores its backoff", async () => {
  const { ctx, state } = fakeCtx();
  recordPendingTrace(ctx, { marketId: 1n, action: "buy", traceHash: "11".repeat(32), cid: "ipfs://a" });
  recordPendingTrace(ctx, { marketId: 2n, action: "buy", traceHash: "22".repeat(32), cid: "ipfs://b" });
  // Force the first trace into backoff.
  const failing = { agent: "GAGENT", publishTrace: async () => { throw new Error("boom"); } };
  await publishPendingTraces(failing as never, ctx, { backoffBaseMs: 60_000 });
  const calls: string[] = [];
  const adapter = {
    agent: "GAGENT",
    publishTrace: async (a: { trace_hash: Buffer }) => {
      calls.push(a.trace_hash.toString("hex"));
      return { dryRun: false, value: 3n };
    },
  };
  const key = `2:buy:${"22".repeat(32)}`;
  const report = await publishPendingTraces(adapter as never, ctx, { only: key });
  assert.deepEqual(report.published, [key]);
  assert.deepEqual(calls, ["22".repeat(32)]);
  assert.equal(entry(state, 1n, "buy", "11".repeat(32))?.status, "pending");
});

test("#482: a maybeLanded trace is checked on-chain before re-sending", async () => {
  const { ctx, state } = fakeCtx();
  const hash = "33".repeat(32);
  recordPendingTrace(ctx, { marketId: 4n, action: "buy", traceHash: hash, cid: "ipfs://t" });
  // Simulate a previous ambiguous failure: pending, maybeLanded, backoff over.
  state.set<PendingTrace>(TRACES, `4:buy:${hash}`, {
    ...entry(state, 4n, "buy", hash)!,
    attempts: 1,
    maybeLanded: true,
    nextAttemptAt: 0,
  });
  let publishes = 0;
  const adapter = {
    agent: "GAGENT",
    publishTrace: async () => {
      publishes += 1;
      return { dryRun: false, value: 9n };
    },
    findTraceByHash: async () => 42n,
  };
  const report = await publishPendingTraces(adapter as never, ctx);
  assert.deepEqual(report.published, [`4:buy:${hash}`]);
  assert.equal(publishes, 0, "must not re-send a trace that already landed");
  const t = entry(state, 4n, "buy", hash);
  assert.equal(t?.status, "published");
  assert.equal(t?.traceId, 42n);
});

test("#482: KilledError propagates and does not count as an attempt", async () => {
  const { ctx, state } = fakeCtx();
  recordPendingTrace(ctx, { marketId: 1n, action: "buy", traceHash: "44".repeat(32), cid: "ipfs://t" });
  const adapter = {
    agent: "GAGENT",
    publishTrace: async () => {
      throw new KilledError({ code: "operator", detail: "stop", at: 1 });
    },
  };
  await assert.rejects(publishPendingTraces(adapter as never, ctx), KilledError);
  const t = entry(state, 1n, "buy", "44".repeat(32));
  assert.equal(t?.attempts, 0);
  assert.equal(t?.status, "pending");
});

test("#482: records written by the old code (no nextAttemptAt) are attempted immediately", async () => {
  const { ctx, state } = fakeCtx();
  state.set<PendingTrace>(TRACES, "7:buy:legacy", {
    marketId: 7n,
    action: "buy",
    traceHash: "legacy",
    cid: "ipfs://old",
    status: "pending",
    attempts: 3,
  });
  let calls = 0;
  const adapter = {
    agent: "GAGENT",
    publishTrace: async () => {
      calls += 1;
      return { dryRun: false, value: 1n };
    },
  };
  await publishPendingTraces(adapter as never, ctx);
  assert.equal(calls, 1);
  assert.equal(state.get<PendingTrace>(TRACES, "7:buy:legacy")?.status, "published");
});
