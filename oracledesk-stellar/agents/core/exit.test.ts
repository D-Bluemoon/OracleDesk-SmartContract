import assert from "node:assert/strict";
import test from "node:test";
import {
  entryPriceBps,
  evaluateExit,
  exitValue,
  isSoftExitError,
  outcomePriceBps,
  sizeExit,
  type ExitParams,
  type PositionView,
} from "./exit.js";
import { calcBuy, calcSell } from "./fpmm.js";
import { sizeSell, type PoolView, type SizingParams } from "./sizing.js";

const USDC = 10_000_000n;

const params: ExitParams = {
  takeProfitBps: 2_000n,
  stopLossBps: 1_500n,
  reversalBps: 300n,
  preCloseSecs: 3_600n,
  preCloseKeepFraction: 2_500n,
  hysteresisBps: 200n,
  cooldownSecs: 600n,
};

const sizing: SizingParams = {
  kellyFractionNumerator: 1n,
  kellyFractionDenominator: 4n,
  bufferBps: 25n,
  slippageBps: 50n,
  minTradeStroops: 1_000_000n,
};

/** A 50/50 pool of `depth` USDC per side with a 1% fee. */
function pool(yes: bigint, no: bigint, feeBps = 100n): PoolView {
  return { reserveYes: yes, reserveNo: no, feeBps, setsMinted: yes > no ? yes : no };
}

/** Buy `spend` of YES into a fresh 1000/1000 USDC pool; return the position and the pool after. */
function boughtYes(spend: bigint) {
  const start = pool(1_000n * USDC, 1_000n * USDC);
  const q = calcBuy(start.reserveYes, start.reserveNo, spend, start.feeBps);
  const after = pool(q.newReserveBought, q.newReserveOther);
  return { shares: q.sharesOut, cost: spend, pool: after };
}

/** Move the pool's YES price by buying `amount` of `side` from it. */
function push(p: PoolView, side: "Yes" | "No", amount: bigint): PoolView {
  if (side === "Yes") {
    const q = calcBuy(p.reserveYes, p.reserveNo, amount, p.feeBps);
    return pool(q.newReserveBought, q.newReserveOther, p.feeBps);
  }
  const q = calcBuy(p.reserveNo, p.reserveYes, amount, p.feeBps);
  return pool(q.newReserveOther, q.newReserveBought, p.feeBps);
}

function view(over: Partial<PositionView> & Pick<PositionView, "shares" | "costBasis" | "pool">): PositionView {
  return {
    outcome: "Yes",
    fairBps: 5_500n,
    uncertaintyBps: 200n,
    closeTime: 1_000_000n,
    now: 0n,
    sizing,
    ...over,
  };
}

test("take-profit triggers at threshold using exit value not mid", () => {
  const b = boughtYes(100n * USDC);
  // Push YES up hard so the mid-price PnL is far above the threshold.
  const moved = push(b.pool, "Yes", 900n * USDC);
  const value = exitValue(moved, "Yes", b.shares);
  const pnl = ((value - b.cost) * 10_000n) / b.cost;
  const mid = (outcomePriceBps(moved, "Yes") * b.shares) / 10_000n;
  const midPnl = ((mid - b.cost) * 10_000n) / b.cost;
  assert.ok(midPnl > pnl, "the curve exit value is below the mid-price mark");
  // Threshold between the two: mid would say exit, exit value says hold.
  const between = (pnl + midPnl) / 2n;
  const hold = evaluateExit(view({ shares: b.shares, costBasis: b.cost, pool: moved, fairBps: 9_000n }), {
    ...params,
    takeProfitBps: between,
  });
  assert.equal(hold.kind, "hold");
  const exit = evaluateExit(view({ shares: b.shares, costBasis: b.cost, pool: moved, fairBps: 9_000n }), {
    ...params,
    takeProfitBps: pnl,
  });
  assert.deepEqual(exit, { kind: "exit", sharesToSell: b.shares, reason: "take_profit" });
});

test("stop-loss requires belief move (hysteresis)", () => {
  const b = boughtYes(100n * USDC);
  const crashed = push(b.pool, "No", 600n * USDC);
  const entry = entryPriceBps({ costBasis: b.cost, shares: b.shares });
  // Price crashed, but the belief still sits at the entry price: hold.
  const noise = evaluateExit(view({ shares: b.shares, costBasis: b.cost, pool: crashed, fairBps: entry }), params);
  assert.equal(noise.kind, "hold");
  // Belief also moved against the position by more than hysteresis: stop out.
  const moved = evaluateExit(
    view({ shares: b.shares, costBasis: b.cost, pool: crashed, fairBps: entry - params.hysteresisBps - 1n }),
    params,
  );
  assert.equal(moved.kind, "exit");
  assert.equal(moved.kind === "exit" && moved.reason, "stop_loss");
});

test("edge reversal sizes via sizeSell", () => {
  const b = boughtYes(100n * USDC);
  const high = push(b.pool, "Yes", 200n * USDC);
  const fair = 4_000n;
  const d = evaluateExit(
    view({ shares: b.shares, costBasis: b.cost, pool: high, fairBps: fair, uncertaintyBps: 100n }),
    { ...params, takeProfitBps: 0n },
  );
  const expected = sizeSell(high, "Yes", { yes: b.shares, no: 0n }, { fairYesBps: fair, uncertaintyBps: 100n }, sizing);
  assert.ok(expected);
  assert.deepEqual(d, { kind: "exit", sharesToSell: expected!.expectedSharesIn, reason: "edge_reversal" });
});

test("pre-close reduces to keep fraction", () => {
  const b = boughtYes(100n * USDC);
  const d = evaluateExit(
    view({ shares: b.shares, costBasis: b.cost, pool: b.pool, closeTime: 10_000n, now: 10_000n - 3_600n }),
    params,
  );
  const keep = (b.shares * params.preCloseKeepFraction) / 10_000n;
  assert.deepEqual(d, { kind: "exit", sharesToSell: b.shares - keep, reason: "pre_close" });
  const early = evaluateExit(
    view({ shares: b.shares, costBasis: b.cost, pool: b.pool, closeTime: 10_000n, now: 10_000n - 3_601n }),
    params,
  );
  assert.equal(early.kind, "hold");
});

const policy = { minSellPriceBps: 500n, maxImpactBps: 500n, maxSlippageBps: 200n };
const sizingParams = { impactMarginBps: 50n, minExitStroops: 1_000_000n, limitToleranceBps: 200n, deadlineSecs: 60n };

test("impact clamp produces partial exit", () => {
  const b = boughtYes(400n * USDC);
  const r = sizeExit(b.pool, "Yes", b.shares, b.shares, 5_000n, policy, sizingParams, 100n);
  assert.equal(r.kind, "sell");
  if (r.kind !== "sell") return;
  assert.ok(r.sized.clamped, "a full exit of a large position must be clamped");
  assert.ok(r.sized.priceBeforeBps - r.sized.priceAfterBps <= policy.maxImpactBps - sizingParams.impactMarginBps);
  assert.ok(r.sized.sharesIn < b.shares);
  assert.equal(r.sized.deadline, 160n);
  // The exact-collateral-out sale really consumes the quoted shares.
  const q = calcSell(b.pool.reserveYes, b.pool.reserveNo, r.sized.collateralOut, b.pool.feeBps);
  assert.equal(q.sharesIn, r.sized.sharesIn);
  // A tiny allowance below the minimum holds instead.
  const tight = sizeExit(b.pool, "Yes", b.shares, b.shares, 5_000n, { ...policy, maxImpactBps: 51n },
    { ...sizingParams, minExitStroops: 10n * USDC }, 0n);
  assert.deepEqual(tight, { kind: "hold", reason: "impact_limited" });
});

test("never sells more than held", () => {
  const b = boughtYes(20n * USDC);
  for (const ask of [b.shares, b.shares * 2n, b.shares * 10n]) {
    const r = sizeExit(b.pool, "Yes", ask, b.shares, 5_000n, { ...policy, maxImpactBps: 10_000n }, sizingParams, 0n);
    assert.equal(r.kind, "sell");
    if (r.kind !== "sell") continue;
    assert.ok(r.sized.sharesIn <= b.shares);
    assert.ok(r.sized.maxSharesIn <= b.shares, "max_shares_in is capped at the holding");
  }
  // Below the treasury's min sell price: hold.
  const low = push(b.pool, "No", 5_000n * USDC);
  const r = sizeExit(low, "Yes", b.shares, b.shares, 5_000n, { ...policy, minSellPriceBps: 9_000n }, sizingParams, 0n);
  assert.deepEqual(r, { kind: "hold", reason: "below_min_sell_price" });
});

test("cooldown suppresses repeated exits", () => {
  const b = boughtYes(100n * USDC);
  const base = view({ shares: b.shares, costBasis: b.cost, pool: b.pool, closeTime: 1_000n, now: 900n });
  assert.equal(evaluateExit(base, params).kind, "exit");
  assert.deepEqual(evaluateExit({ ...base, lastExitAt: 900n - 599n }, params), { kind: "hold", reason: "cooldown" });
  assert.equal(evaluateExit({ ...base, lastExitAt: 900n - 600n }, params).kind, "exit");
});

test("NO positions are evaluated on the NO price", () => {
  const start = pool(1_000n * USDC, 1_000n * USDC);
  const q = calcBuy(start.reserveNo, start.reserveYes, 100n * USDC, start.feeBps);
  const after = pool(q.newReserveOther, q.newReserveBought);
  assert.ok(outcomePriceBps(after, "No") > 5_000n);
  const d = evaluateExit(
    view({ outcome: "No", shares: q.sharesOut, costBasis: 100n * USDC, pool: after, closeTime: 1n, now: 1n }),
    params,
  );
  assert.equal(d.kind, "exit");
});

test("soft treasury errors are recognised", () => {
  assert.ok(isSoftExitError(new Error("HostError: Error(Contract, #25)")));
  assert.ok(isSoftExitError(new Error("PriceOutOfBand")));
  assert.ok(!isSoftExitError(new Error("Error(Contract, #9)")));
});
