import assert from "node:assert/strict";
import test from "node:test";
import { BPS } from "../fpmm.js";
import { planArbitrage, type MarketSnapshot, type RelationDecl } from "./arbitrage.js";
import { capByPolicy, legLimits, unwindFloorProceeds, unwindLimitBps } from "./arb-limits.js";

const NOW = 1_700_000_000;
const relation: RelationDecl = {
  id: "imp",
  type: "implies",
  a: 0,
  b: 1,
  resolution: { a: { mechanism: "price", source: "reflector:XLM" }, b: { mechanism: "price", source: "reflector:XLM" } },
  voidCorrelation: "joint",
  maxCloseSkewSecs: 0,
};

function snapshot(id: bigint, yesBps: bigint, seed: bigint): MarketSnapshot {
  const r = seedReserves(seed, yesBps);
  return { id, reserveYes: r.reserveYes, reserveNo: r.reserveNo, feeBps: 100n, closeTime: BigInt(NOW + 86_400), status: "Open", resolutionHash: "00".repeat(32) };
}

import { seedReserves } from "../fpmm.js";

function plan(): ReturnType<typeof planArbitrage>["plan"] {
  const a = snapshot(0n, 7000n, 20_000_000_000n);
  const b = snapshot(1n, 4000n, 5_000_000_000n);
  return planArbitrage({
    relation,
    graphHash: "f".repeat(64),
    markets: new Map([[0n, a], [1n, b]]),
    holdings: new Map(),
    caps: { maxTrade: 10n ** 15n, marketHeadroom: new Map([[0n, 10n ** 15n], [1n, 10n ** 15n]]), dailyRemaining: 10n ** 15n, maxNotional: 2_000_000_000n },
    thresholds: { minProfit: 1n, minProfitBps: 0n },
  }).plan!;
}

test("limits keep the plan profitable at its bounds", () => {
  const p = plan()!;
  const { leg1Bps, leg2Bps } = legLimits(p, p.profit, "leg2-reserve", 0n);
  // Leg one alone never pays more than its own limit allows per share…
  assert.ok(leg1Bps > 0n && leg1Bps <= BPS);
  assert.ok(leg2Bps > 0n && leg2Bps <= BPS);
  // …and the two budgets together cannot exceed the payout minus the minimum.
  const spent = (leg1Bps * p.shares + leg2Bps * p.shares) / BPS;
  assert.ok(spent <= p.payoutGain, `combined spend ${spent} exceeds the guaranteed payout ${p.payoutGain}`);
});

test("leg2-reserve gives leg one its quoted cost plus headroom, leg two the rest", () => {
  const p = plan()!;
  const limits = legLimits(p, 1n, "leg2-reserve", 123n);
  const leg1Budget = (limits.leg1Bps * p.shares) / BPS;
  assert.ok(leg1Budget >= p.legs[0].collateral, "leg one keeps at least its quoted cost");
  assert.ok(leg1Budget <= p.legs[0].collateral + 123n + 1n, "leg one's headroom is the configured loss tolerance");
  const proportional = legLimits(p, 1n, "proportional", 0n);
  assert.ok(proportional.leg1Bps > 0n && proportional.leg2Bps > 0n);
});

test("the treasury price policy caps a leg limit (#368)", () => {
  const p = plan()!;
  const limits = legLimits(p, 1n);
  assert.equal(capByPolicy(limits.leg1Bps, 5_000n), 5_000n);
  assert.equal(capByPolicy(limits.leg2Bps, undefined), limits.leg2Bps);
  assert.equal(capByPolicy(limits.leg1Bps, 0n), limits.leg1Bps);
});

test("the unwind floor and its sell-side limit price are consistent", () => {
  const cost = 1_000_000n;
  const shares = 100n;
  const proceeds = unwindFloorProceeds(cost, 9_000n);
  assert.equal(proceeds, 900_000n);
  const limitBps = unwindLimitBps(cost, shares, 9_000n);
  assert.ok(limitBps > 0n && limitBps <= BPS);
  // Relaxing by an explicit loss budget lowers both floor and limit.
  assert.ok(unwindFloorProceeds(cost, 9_000n, 1_000n) < proceeds);
  assert.ok(unwindLimitBps(cost, shares, 9_000n, 1_000n) <= limitBps);
});
