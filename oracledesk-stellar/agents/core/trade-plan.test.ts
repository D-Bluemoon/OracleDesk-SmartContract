import assert from "node:assert/strict";
import test from "node:test";
import { BPS, calcBuy, MAX_SETS, priceYesBps } from "./fpmm.js";
import { decideTrade, decideTradeSized, type MarketState } from "./strategy.js";
import type { CapsView, Holdings, PoolView, SizingParams } from "./sizing.js";
import { decide, finalize, planTrade, type TradeCandidateInput, type TradePlan, type TradePlanDeps } from "./trade-plan.js";

const params: SizingParams = {
  kellyFractionNumerator: 1n,
  kellyFractionDenominator: 4n,
  bufferBps: 25n,
  slippageBps: 50n,
  minTradeStroops: 1n,
};

function pool(overrides: Partial<PoolView> = {}): PoolView {
  return { reserveYes: 1_000_000_000n, reserveNo: 1_000_000_000n, feeBps: 100n, setsMinted: 0n, ...overrides };
}

function caps(overrides: Partial<CapsView> = {}): CapsView {
  return {
    maxTrade: 100_000_000n,
    maxMarket: 500_000_000n,
    marketExposure: 0n,
    maxDaily: 1_000_000_000n,
    dailyUsed: 0n,
    availableCapital: 200_000_000n,
    ...overrides,
  };
}

function market(yesBps: number, marketId = 1): MarketState {
  return { marketId, question: "q", yesBps, closeTime: 10_000, reserveYesStroops: 1_000_000_000n, reserveNoStroops: 1_000_000_000n, feeBps: 100 };
}

function quoteOf(p: PoolView) {
  return (outcome: "Yes" | "No", collateralIn: bigint): bigint =>
    calcBuy(outcome === "Yes" ? p.reserveYes : p.reserveNo, outcome === "Yes" ? p.reserveNo : p.reserveYes, collateralIn, p.feeBps).sharesOut;
}

function deps(p: PoolView, overrides: Partial<TradePlanDeps> = {}): TradePlanDeps {
  return {
    minEdgeBps: 300,
    tradeSizeStroops: 50_000_000n,
    slippageBps: 50n,
    sizingParams: params,
    quote: quoteOf(p),
    ...overrides,
  };
}

/**
 * The pre-#491 `traderTask` decision, verbatim: `decideTradeSized` when
 * pool/holdings/caps/sizingParams exist, else `decideTrade`, then the
 * quote-derived `minSharesOut` and `limitPriceBps`. `planTrade` must agree
 * with it on every candidate.
 */
function preRefactor(c: TradeCandidateInput, d: TradePlanDeps): TradePlan {
  const sized = c.pool && c.holdings && c.caps && d.sizingParams
    ? decideTradeSized(
        c.market,
        c.pool,
        c.holdings,
        c.caps,
        { fairYesBps: BigInt(c.fairValueBps), uncertaintyBps: c.uncertaintyBps ?? d.uncertaintyBps ?? 0n },
        d.sizingParams,
        d.minEdgeBps,
      )
    : undefined;
  const decision = sized ?? decideTrade(c.market, c.fairValueBps, { minEdgeBps: d.minEdgeBps, tradeSizeStroops: d.tradeSizeStroops });
  if (decision.action === "skip") return { action: "skip", reasoning: decision.reasoning, decision };
  const outcome = decision.outcome!;
  const collateralIn = decision.collateralInStroops!;
  const quoted = d.quote(outcome, collateralIn);
  const minSharesOut = sized?.sizedBuy?.minSharesOut ?? (quoted * (BPS - d.slippageBps)) / BPS;
  const limitPriceBps = sized?.sizing
    ? Number(sized.sizing.inputs.targetBps)
    : outcome === "Yes" ? c.fairValueBps : Number(BPS) - c.fairValueBps;
  return {
    action: "buy",
    outcome,
    collateralIn,
    minSharesOut,
    limitPriceBps,
    risk: {
      kind: "buy",
      amount: collateralIn,
      priceBeforeBps: BigInt(limitPriceBps),
      priceAfterBps: BigInt(limitPriceBps),
      quotedShares: quoted,
      minSharesOut,
    },
    decision,
  };
}

const holdings: Holdings = { yes: 10_000_000n, no: 0n };
const empty: Holdings = { yes: 0n, no: 0n };

/** 20 candidates spanning both paths, edges, outcomes and skip reasons. */
const table: { c: TradeCandidateInput; d: TradePlanDeps }[] = [];
for (const yesBps of [3_000, 5_000, 7_000]) {
  for (const fair of [3_500, 5_000, 8_000]) {
    table.push({ c: { market: market(yesBps), fairValueBps: fair, pool: pool(), holdings: empty, caps: caps() }, d: deps(pool()) });
  }
}
table.push(
  { c: { market: market(4_000), fairValueBps: 6_000, pool: pool(), holdings, caps: caps() }, d: deps(pool()) },
  { c: { market: market(4_000), fairValueBps: 4_100, pool: pool(), holdings: empty, caps: caps() }, d: deps(pool()) },
  { c: { market: market(4_000), fairValueBps: 6_000 }, d: deps(pool(), { sizingParams: undefined }) },
  { c: { market: market(4_000), fairValueBps: 6_000 }, d: deps(pool(), { sizingParams: undefined, slippageBps: 200n }) },
  { c: { market: market(5_000), fairValueBps: 5_600, pool: pool(), holdings: empty, caps: caps({ maxTrade: 0n }) }, d: deps(pool()) },
  { c: { market: market(5_000), fairValueBps: 5_600, pool: pool(), holdings: empty, caps: caps({ maxDaily: 0n }) }, d: deps(pool()) },
  { c: { market: market(5_000), fairValueBps: 5_600, pool: pool({ setsMinted: 999_999_999_999_999_000n }), holdings: empty, caps: caps() }, d: deps(pool()) },
  { c: { market: market(5_000), fairValueBps: 5_600, pool: pool(), holdings: empty, caps: caps(), uncertaintyBps: 400n }, d: deps(pool(), { uncertaintyBps: 300n }) },
  { c: { market: market(5_000), fairValueBps: 5_600, pool: pool(), holdings: empty, caps: caps() }, d: deps(pool(), { minEdgeBps: 600 }) },
  { c: { market: market(8_000), fairValueBps: 6_500, pool: pool(), holdings: empty, caps: caps() }, d: deps(pool()) },
  { c: { market: market(2_000), fairValueBps: 2_500, pool: pool({ reserveYes: 50_000_000n, reserveNo: 200_000_000n }), holdings: empty, caps: caps() }, d: deps(pool({ reserveYes: 50_000_000n, reserveNo: 200_000_000n })) },
);
assert.equal(table.length, 20);

test("planTrade matches the pre-refactor traderTask decision on a table of candidates", () => {
  for (const { c, d } of table) {
    assert.deepEqual(planTrade(c, d), preRefactor(c, d), `candidate market=${c.market.marketId} fair=${c.fairValueBps}`);
  }
});

test("decide and finalize compose to planTrade, and a skip never quotes", () => {
  for (const { c, d } of table) {
    const decided = decide(c, d);
    if (decided.decision.action === "skip") {
      let quoted = 0;
      const spy: TradePlanDeps = { ...d, quote: () => { quoted++; return 0n; } };
      assert.deepEqual(planTrade(c, spy), finalize(decided, 0n));
      assert.equal(quoted, 0, "a skipped candidate must not quote");
    } else {
      const q = d.quote(decided.decision.outcome!, decided.decision.collateralInStroops!);
      assert.deepEqual(finalize(decided, q), planTrade(c, d));
    }
  }
});

test("legacy plan: minSharesOut from the slippage bound and limit price from fair value", () => {
  const p = pool();
  const c: TradeCandidateInput = { market: market(4_000), fairValueBps: 6_000 };
  const d = deps(p, { sizingParams: undefined, slippageBps: 100n });
  const plan = planTrade(c, d);
  assert.equal(plan.action, "buy");
  if (plan.action !== "buy") return;
  const quoted = calcBuy(p.reserveYes, p.reserveNo, plan.collateralIn, p.feeBps).sharesOut;
  assert.equal(plan.minSharesOut, (quoted * (BPS - 100n)) / BPS);
  assert.equal(plan.limitPriceBps, 6_000, "YES buy limits at the fair value");
  assert.equal(plan.risk.quotedShares, quoted);
  assert.equal(plan.risk.priceBeforeBps, 6_000n);
  const no = planTrade({ ...c, market: market(5_000), fairValueBps: 4_000 }, d);
  if (no.action !== "buy") throw new Error("expected a NO buy");
  assert.equal(no.outcome, "No");
  assert.equal(no.limitPriceBps, 6_000, "NO buy limits at 10000 − fair");
});

test("sized plan: minSharesOut and limit price come from the SizingReport", () => {
  const p = pool();
  const c: TradeCandidateInput = { market: market(4_000), fairValueBps: 6_000, pool: p, holdings: empty, caps: caps() };
  const plan = planTrade(c, deps(p));
  assert.equal(plan.action, "buy");
  if (plan.action !== "buy") return;
  assert.equal(plan.decision.sizedBuy?.minSharesOut, plan.minSharesOut);
  assert.equal(plan.limitPriceBps, Number(plan.decision.sizing!.inputs.targetBps));
  assert.ok(plan.minSharesOut > 0n);
  assert.equal(priceYesBps(p.reserveYes, p.reserveNo), 5_000n, "the pool starts balanced");
  assert.ok(plan.collateralIn <= caps().maxTrade);
});

test("max_sets binds the plan when setsMinted approaches the limit (#491)", () => {
  const p = pool({ setsMinted: MAX_SETS - 10_000_000n });
  const fullKelly: SizingParams = { ...params, kellyFractionNumerator: 1n, kellyFractionDenominator: 1n };
  const plan = planTrade(
    { market: market(5_000), fairValueBps: 8_000, pool: p, holdings: empty, caps: caps() },
    deps(p, { sizingParams: fullKelly }),
  );
  assert.equal(plan.action, "buy");
  if (plan.action !== "buy") return;
  assert.equal(plan.decision.sizedBuy?.binding, "max_sets");
  assert.ok(plan.decision.sizing!.limits.max_sets < 10_000_000n + 1_000_000n, "headroom is the remaining sets");
});
