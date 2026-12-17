/**
 * Per-position exit policy for the trader (#342).
 *
 * The trader used to buy and hold to resolution. `evaluateExit` decides, for
 * one held position, whether to keep it or to reduce it, under four rules:
 *
 *  - take-profit:   the position's *exit value* (what selling it on the
 *                   constant-product curve actually returns, fee included)
 *                   is at least `takeProfitBps` above its cost basis;
 *  - stop-loss:     the exit value is at least `stopLossBps` below the cost
 *                   basis AND the belief has moved against the position by
 *                   more than `hysteresisBps` (noise alone never stops out);
 *  - edge reversal: the held side's fair value plus its uncertainty is more
 *                   than `reversalBps` below the current price; the size is
 *                   delegated to `sizeSell` (Kelly rebalancing, #93);
 *  - pre-close:     the market closes within `preCloseSecs`; reduce to
 *                   `preCloseKeepFraction` (bps) of the position.
 *
 * `sizeExit` then turns a share target into the exact `agent_sell_v2`
 * arguments, never selling more than held and never moving the price by
 * more than the treasury's `max_impact_bps` minus a safety margin.
 *
 * Everything here is pure (no I/O, no clock) so the runtime, the simulator
 * and the tests share one implementation.
 */
import { BPS, calcSell, collateralOutForShares, MathError, priceYesBps } from "./fpmm.js";
import { sizeSell, type PoolView, type SizingParams } from "./sizing.js";

export type Outcome = "Yes" | "No";

export interface ExitParams {
  takeProfitBps: bigint;
  stopLossBps: bigint;
  reversalBps: bigint;
  preCloseSecs: bigint;
  /** Fraction of the position kept by the pre-close rule, in bps. */
  preCloseKeepFraction: bigint;
  hysteresisBps: bigint;
  cooldownSecs: bigint;
}

export interface PositionView {
  outcome: Outcome;
  shares: bigint;
  /** Collateral spent on the shares still held (stroops). */
  costBasis: bigint;
  pool: PoolView;
  /** Fair YES probability in bps (the held side's is derived). */
  fairBps: bigint;
  uncertaintyBps: bigint;
  closeTime: bigint;
  now: bigint;
  lastExitAt?: bigint;
  /** Kelly sizing parameters, needed by the edge-reversal rule. */
  sizing?: SizingParams;
}

export type ExitReason = "take_profit" | "stop_loss" | "edge_reversal" | "pre_close";

export type ExitDecision =
  | { kind: "hold"; reason: string }
  | { kind: "exit"; sharesToSell: bigint; reason: ExitReason };

/** Price of `outcome` in bps. */
export function outcomePriceBps(pool: PoolView, outcome: Outcome): bigint {
  const yes = priceYesBps(pool.reserveYes, pool.reserveNo);
  return outcome === "Yes" ? yes : BPS - yes;
}

function orient(pool: PoolView, outcome: Outcome): [bigint, bigint] {
  return outcome === "Yes" ? [pool.reserveYes, pool.reserveNo] : [pool.reserveNo, pool.reserveYes];
}

/**
 * Mark-to-exit value: the collateral selling `shares` returns on the curve,
 * fee included (so PnL never double-counts it). Zero when the pool cannot
 * absorb any of it.
 */
export function exitValue(pool: PoolView, outcome: Outcome, shares: bigint): bigint {
  if (shares <= 0n) return 0n;
  const [sold, other] = orient(pool, outcome);
  try {
    const out = collateralOutForShares(sold, other, shares, pool.feeBps);
    return out > 0n ? out : 0n;
  } catch (error) {
    if (error instanceof MathError) return 0n;
    throw error;
  }
}

/** Entry price per share of the position, in bps (`costBasis / shares`). */
export function entryPriceBps(p: Pick<PositionView, "costBasis" | "shares">): bigint {
  return p.shares > 0n ? (p.costBasis * BPS) / p.shares : 0n;
}

function validate(x: ExitParams): void {
  for (const [k, v] of Object.entries(x)) {
    if (typeof v !== "bigint" || v < 0n) throw new RangeError(`exit param ${k} must be a non-negative bigint`);
  }
  if (x.preCloseKeepFraction > BPS) throw new RangeError("preCloseKeepFraction must be <= 10000 bps");
}

export function evaluateExit(p: PositionView, x: ExitParams): ExitDecision {
  validate(x);
  if (p.shares <= 0n) return { kind: "hold", reason: "no_position" };
  if (p.lastExitAt !== undefined && p.now - p.lastExitAt < x.cooldownSecs) {
    return { kind: "hold", reason: "cooldown" };
  }
  const price = outcomePriceBps(p.pool, p.outcome);
  const fairHeld = p.outcome === "Yes" ? p.fairBps : BPS - p.fairBps;

  // Pre-close de-risking first: resolution risk peaks at close and a void
  // pays only (yes+no)/2, so uncertainty there is not something to hold
  // through. It ignores PnL on purpose.
  const secsToClose = p.closeTime - p.now;
  if (x.preCloseSecs > 0n && secsToClose <= x.preCloseSecs) {
    const keep = (p.shares * x.preCloseKeepFraction) / BPS;
    const sell = p.shares - keep;
    if (sell > 0n) return { kind: "exit", sharesToSell: sell, reason: "pre_close" };
  }

  const value = exitValue(p.pool, p.outcome, p.shares);
  if (p.costBasis > 0n) {
    const pnlBps = ((value - p.costBasis) * BPS) / p.costBasis;
    if (x.takeProfitBps > 0n && pnlBps >= x.takeProfitBps) {
      return { kind: "exit", sharesToSell: p.shares, reason: "take_profit" };
    }
    const entry = entryPriceBps(p);
    const beliefAgainst = fairHeld + x.hysteresisBps < entry;
    if (x.stopLossBps > 0n && pnlBps <= -x.stopLossBps && beliefAgainst) {
      return { kind: "exit", sharesToSell: p.shares, reason: "stop_loss" };
    }
  }

  // Edge reversal: even the optimistic end of the belief is below the
  // market by more than reversalBps. Kelly rebalancing sizes the sale.
  if (fairHeld + p.uncertaintyBps + x.reversalBps < price && p.sizing) {
    const holdings = p.outcome === "Yes" ? { yes: p.shares, no: 0n } : { yes: 0n, no: p.shares };
    const sized = sizeSell(
      p.pool,
      p.outcome,
      holdings,
      { fairYesBps: p.fairBps, uncertaintyBps: p.uncertaintyBps },
      p.sizing,
    );
    if (sized && sized.expectedSharesIn > 0n) {
      const shares = sized.expectedSharesIn < p.shares ? sized.expectedSharesIn : p.shares;
      return { kind: "exit", sharesToSell: shares, reason: "edge_reversal" };
    }
  }
  return { kind: "hold", reason: "within_bands" };
}

/** Treasury `PricePolicy` fields the exit sizer must honour. */
export interface SellPolicy {
  minSellPriceBps: bigint;
  maxImpactBps: bigint;
  maxSlippageBps: bigint;
}

export interface ExitSizingParams {
  /** Kept below `maxImpactBps` (the treasury rejects `>`). */
  impactMarginBps: bigint;
  /** Below this, the clamped exit waits for the next tick. */
  minExitStroops: bigint;
  /** Fair-value tolerance for the per-share sell floor. */
  limitToleranceBps: bigint;
  deadlineSecs: bigint;
}

export interface SizedExit {
  collateralOut: bigint;
  /** Shares the sale is quoted to consume. */
  sharesIn: bigint;
  /** `agent_sell_v2.max_shares_in`: quote + slippage, capped at held. */
  maxSharesIn: bigint;
  limitPriceBps: bigint;
  deadline: bigint;
  priceBeforeBps: bigint;
  priceAfterBps: bigint;
  /** True when the impact clamp reduced the requested size. */
  clamped: boolean;
}

export type ExitSizing = { kind: "sell"; sized: SizedExit } | { kind: "hold"; reason: string };

/**
 * Size a sale of up to `sharesToSell` (never more than `held`). The sale is
 * exact-collateral-out, so the collateral is always derived from shares via
 * `collateralOutForShares` and re-checked with `calcSell`; the share count
 * is binary-searched down until the price moves by at most
 * `maxImpactBps - impactMarginBps`. A sale clamped below `minExitStroops`
 * holds with `impact_limited` and retries next tick, which turns a large
 * exit into a natural TWAP-style unwind.
 */
export function sizeExit(
  pool: PoolView,
  outcome: Outcome,
  sharesToSell: bigint,
  held: bigint,
  fairBps: bigint,
  policy: SellPolicy,
  params: ExitSizingParams,
  now: bigint,
): ExitSizing {
  const want = sharesToSell < held ? sharesToSell : held;
  if (want <= 0n) return { kind: "hold", reason: "nothing_to_sell" };
  const before = outcomePriceBps(pool, outcome);
  if (before < policy.minSellPriceBps) return { kind: "hold", reason: "below_min_sell_price" };
  const allowed = policy.maxImpactBps > params.impactMarginBps ? policy.maxImpactBps - params.impactMarginBps : 0n;
  const [sold, other] = orient(pool, outcome);

  const quote = (shares: bigint) => {
    const collateral = collateralOutForShares(sold, other, shares, pool.feeBps);
    if (collateral <= 0n) throw new MathError("invalid input");
    const q = calcSell(sold, other, collateral, pool.feeBps);
    const afterYes = outcome === "Yes"
      ? priceYesBps(q.newReserveSold, q.newReserveOther)
      : priceYesBps(q.newReserveOther, q.newReserveSold);
    const after = outcome === "Yes" ? afterYes : BPS - afterYes;
    return { collateral, q, after };
  };
  const fits = (shares: bigint) => {
    try {
      const r = quote(shares);
      return r.q.sharesIn <= held && before - r.after <= allowed ? r : undefined;
    } catch (error) {
      if (error instanceof MathError) return undefined;
      throw error;
    }
  };

  let best = fits(want);
  let shares = want;
  if (!best) {
    let lo = 0n;
    let hi = want;
    while (lo < hi) {
      const mid = (lo + hi + 1n) / 2n;
      if (fits(mid)) lo = mid;
      else hi = mid - 1n;
    }
    shares = lo;
    best = lo > 0n ? fits(lo) : undefined;
  }
  if (!best || best.collateral < params.minExitStroops) return { kind: "hold", reason: "impact_limited" };

  const slip = (best.q.sharesIn * (BPS + policy.maxSlippageBps)) / BPS;
  const maxSharesIn = slip < held ? slip : held;
  const fairHeld = outcome === "Yes" ? fairBps : BPS - fairBps;
  const floor = fairHeld > params.limitToleranceBps ? fairHeld - params.limitToleranceBps : 0n;
  // The contract checks the *average* execution price; never ask for more
  // than this sale actually achieves, or the limit makes it revert.
  const achieved = (best.collateral * BPS) / best.q.sharesIn;
  const limitPriceBps = floor < achieved ? floor : achieved;
  return {
    kind: "sell",
    sized: {
      collateralOut: best.collateral,
      sharesIn: best.q.sharesIn,
      maxSharesIn,
      limitPriceBps,
      deadline: now + params.deadlineSecs,
      priceBeforeBps: before,
      priceAfterBps: best.after,
      clamped: shares < want,
    },
  };
}

/** Treasury errors on a sell that mean "not now", not "the task failed". */
export const EXIT_SOFT_ERRORS = ["PriceOutOfBand", "PriceImpactExceeded", "SlippageExceeded", "MarketCoreSlippageExceeded", "Paused"];

export function isSoftExitError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  // Treasury codes Paused=10, PriceOutOfBand=24, PriceImpactExceeded=25,
  // SlippageExceeded=27, MarketCoreSlippageExceeded=39 surface as
  // `Error(Contract, #N)`.
  return EXIT_SOFT_ERRORS.some((e) => text.includes(e)) || /Error\(Contract, #(10|24|25|27|39)\)/.test(text);
}
