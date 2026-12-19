import assert from "node:assert/strict";
import test from "node:test";
import { calcBuy } from "../../core/fpmm.js";
import type { ExitParams, ExitSizingParams } from "../../core/exit.js";
import type { TraceStore } from "../../core/trace.js";
import { MarketLocks } from "../locks.js";
import { memoryLogger } from "../log.js";
import type { TaskContext } from "../runtime.js";
import { MemoryStateStore } from "../state.js";
import { TRACES, type PendingTrace } from "./traces.js";
import { traderTick, type TraderCandidate, type TraderDeps } from "./trader.js";
import { loadPosition, POSITIONS, recordBuyFill, type PositionRecord } from "./trader-exit.js";

const USDC = 10_000_000n;
const NOW = 1_000_000;

const params: ExitParams = {
  takeProfitBps: 2_000n,
  stopLossBps: 2_000n,
  reversalBps: 300n,
  preCloseSecs: 1_800n,
  preCloseKeepFraction: 0n,
  hysteresisBps: 200n,
  cooldownSecs: 600n,
};
const sizing: ExitSizingParams = { impactMarginBps: 50n, minExitStroops: 1_000_000n, limitToleranceBps: 200n, deadlineSecs: 60n };
const policy = { maxBuyPriceBps: 9_500n, minSellPriceBps: 500n, maxImpactBps: 500n, maxSlippageBps: 200n };

function ctxFor(state = new MemoryStateStore()) {
  const log = memoryLogger();
  const events: string[] = [];
  const ctx: TaskContext = {
    signal: new AbortController().signal,
    kill: async () => {},
    state,
    locks: new MarketLocks(state),
    submit: async (fn, intent) => {
      events.push(`submit:${intent}`);
      return fn();
    },
    log,
    now: () => NOW * 1000,
  };
  return { ctx, log, events, state };
}

/** A pool after the treasury bought `spend` of YES into 1000/1000 USDC. */
function heldPool(spend: bigint) {
  const q = calcBuy(1_000n * USDC, 1_000n * USDC, spend, 100n);
  return { reserveYes: q.newReserveBought, reserveNo: q.newReserveOther, shares: q.sharesOut };
}

function candidate(marketId: number, closeTime: number, spend = 20n * USDC): TraderCandidate {
  const p = heldPool(spend);
  return {
    market: {
      marketId,
      question: "q",
      yesBps: 5_000,
      closeTime,
      reserveYesStroops: p.reserveYes,
      reserveNoStroops: p.reserveNo,
      feeBps: 100,
    },
    fairValueBps: 5_000,
    holdings: { yes: p.shares, no: 0n },
    setsMinted: 1_000n * USDC,
  };
}

function adapter(events: string[], sell: (args: unknown) => Promise<unknown>, mode: "live" | "dry-run" = "live") {
  return {
    mode,
    agent: "GTRADER",
    quoteBuy: async () => 1_000_000n,
    agentBuyV2: async (args: unknown) => {
      events.push("buy");
      return { dryRun: false as const, value: 999n, args };
    },
    agentSellV2: async (args: unknown) => {
      events.push("sell");
      return sell(args);
    },
    pricePolicy: async () => policy,
    publishTrace: async () => {
      events.push("publishTrace");
      return { dryRun: false as const, value: 1n };
    },
  } as unknown as TraderDeps["adapter"];
}

function deps(a: TraderDeps["adapter"], held: TraderCandidate[], entries: TraderCandidate[], puts: string[]): TraderDeps {
  const traceStore: TraceStore = {
    put: async (hash, json) => {
      puts.push(json);
      return { cid: `local://${hash}` };
    },
  };
  return {
    adapter: a,
    traceStore,
    candidates: async () => entries,
    minEdgeBps: 500,
    tradeSizeStroops: 10n * USDC,
    slippageBps: 50n,
    deadlineSecs: 60,
    nowSecs: () => NOW,
    exit: { heldCandidates: async () => held, params, sizing, backoffSecs: 120 },
  };
}

test("sell trace recorded before agentSellV2", async () => {
  const { ctx, events, state } = ctxFor();
  const puts: string[] = [];
  const near = candidate(7, NOW + 600); // inside preCloseSecs
  await traderTick(deps(adapter(events, async () => ({ dryRun: false, value: 5n })), [near], [], puts), ctx);
  const sellAt = events.indexOf("sell");
  const traceAt = events.indexOf("publishTrace");
  assert.ok(sellAt > 0, "a sell was submitted");
  assert.ok(traceAt >= 0 && traceAt < sellAt, "the sell trace was published before the sale");
  const trace = JSON.parse(puts[0]!);
  assert.equal(trace.action, "sell");
  assert.equal(trace.inputs.decision.reason, "pre_close");
  const pending = [...state.entries<PendingTrace>(TRACES)].map(([, t]) => t);
  assert.ok(pending.some((t) => t.action === "sell"));
  assert.equal(loadPosition(ctx, 7)?.lastExitAt, NOW);
});

test("PriceImpactExceeded → hold, task ok", async () => {
  const { ctx, events, log } = ctxFor();
  const near = candidate(8, NOW + 60);
  await traderTick(
    deps(adapter(events, async () => {
      throw new Error("HostError: Error(Contract, #25)");
    }), [near], [], []),
    ctx,
  );
  assert.ok(log.entries.some((e) => e.event === "TRADER_EXIT_REJECTED"));
  assert.equal(loadPosition(ctx, 8)?.backoffUntil, NOW + 120);
  // A non-policy failure still propagates.
  const other = ctxFor();
  await assert.rejects(
    traderTick(deps(adapter(other.events, async () => {
      throw new Error("Error(Contract, #9)");
    }), [candidate(9, NOW + 60)], [], []), other.ctx),
  );
});

test("no buy after exit in same tick", async () => {
  const { ctx, events, log } = ctxFor();
  const near = candidate(11, NOW + 60);
  // The entry candidate for the same market would otherwise buy (fair >> price).
  const entry: TraderCandidate = { ...near, fairValueBps: 9_000 };
  await traderTick(deps(adapter(events, async () => ({ dryRun: false, value: 5n }), "dry-run"), [near], [entry], []), ctx);
  assert.ok(events.includes("sell"));
  assert.ok(!events.includes("buy"), "never buys back into a market it just exited");
  assert.ok(log.entries.some((e) => e.event === "TRADER_SKIP_RECENT_EXIT"));
});

test("exits evaluated for near-close held markets", async () => {
  const { ctx, events } = ctxFor();
  // 30 s to close: chainCandidates would have filtered it out of entries,
  // but the held-positions pass still sees and de-risks it.
  const almostClosed = candidate(12, NOW + 30);
  await traderTick(deps(adapter(events, async () => ({ dryRun: false, value: 5n })), [almostClosed], [], []), ctx);
  assert.ok(events.includes("sell"));
});

test("held position far from close and within bands is held", async () => {
  const { ctx, events, log } = ctxFor();
  await traderTick(deps(adapter(events, async () => ({ dryRun: false, value: 5n })), [candidate(13, NOW + 86_400)], [], []), ctx);
  assert.ok(!events.includes("sell"));
  assert.ok(log.entries.some((e) => e.event === "TRADER_EXIT_DECISION" && (e.fields.decision as { kind: string }).kind === "hold"));
});

test("cost basis is recorded from fills and initialised approx from chain", async () => {
  const { ctx, state } = ctxFor();
  recordBuyFill(ctx, 21, "Yes", 100n, 60n);
  recordBuyFill(ctx, 21, "Yes", 50n, 40n);
  assert.deepEqual(loadPosition(ctx, 21)?.yes, { shares: 150n, cost: 100n });
  // First sight of an on-chain position with no record: approximate basis.
  const events: string[] = [];
  await traderTick(deps(adapter(events, async () => ({ dryRun: false, value: 1n })), [candidate(22, NOW + 86_400)], [], []), ctx);
  const rec = state.get<PositionRecord>(POSITIONS, "22");
  assert.ok(rec?.approx);
  assert.ok(rec!.yes.shares > 0n && rec!.yes.cost > 0n);
});
