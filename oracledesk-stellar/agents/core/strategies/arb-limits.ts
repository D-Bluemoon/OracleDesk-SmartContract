/**
 * Per-leg price limits for arbitrage execution (#368).
 *
 * A plan is only worth executing while the sum the legs cost stays below the
 * payoff they guarantee minus the configured minimum profit. That budget can
 * be split across the two legs several ways; the executor uses
 * `leg2-reserve` by default: leg one gets exactly its re-quoted cost plus
 * `maxLegLoss` of headroom (it is the leg the plan already re-quotes before
 * submitting), and leg two gets everything left, because it is the leg that
 * actually absorbs whatever slippage leg one's fill caused.
 *
 * The resulting `limit_price_bps` is the worst average price per share the
 * leg may pay (market-core's `buy_v2` semantics: fee included, per-share).
 * It is computed from the *minimum* shares a leg must receive, never from the
 * quoted shares, so a fill exactly at `min_shares_out` cannot trip
 * `LimitPriceExceeded`.
 */
import { BPS } from "../fpmm.js";
import type { ArbPlan } from "./arbitrage.js";

export type LimitSplit = "proportional" | "leg2-reserve";

export interface LegLimits {
  leg1Bps: bigint;
  leg2Bps: bigint;
}

function limitFor(budget: bigint, shares: bigint): bigint {
  if (shares <= 0n) return BPS;
  // Average price per share, expressed against a 1-stroop share unit.
  return (budget * BPS) / shares;
}

/**
 * Limits that keep the plan profitable at its bounds: spending up to
 * `leg1Bps × shares` on leg one and `leg2Bps × shares` on leg two still
 * leaves at least `minProfit` of the guaranteed payout.
 */
export function legLimits(
  plan: ArbPlan,
  minProfit: bigint,
  split: LimitSplit = "leg2-reserve",
  maxLegLoss = 0n,
): LegLimits {
  const shares = plan.shares;
  const payoff = plan.payoutGain;
  const totalBudget = payoff > minProfit ? payoff - minProfit : 0n;
  const leg1 = plan.legs[0];
  const leg2 = plan.legs[1];
  if (split === "proportional") {
    const cost = leg1.collateral + leg2.collateral;
    if (cost <= 0n) return { leg1Bps: BPS, leg2Bps: BPS };
    const b1 = (totalBudget * leg1.collateral) / cost;
    return {
      leg1Bps: limitFor(b1, shares),
      leg2Bps: limitFor(totalBudget - b1 > 0n ? totalBudget - b1 : 0n, shares),
    };
  }
  // leg2-reserve: leg one keeps its quoted cost plus the re-quote headroom,
  // leg two receives the remainder of the profit budget.
  const leg1Budget = leg1.collateral + maxLegLoss;
  const leg1Cap = leg1Budget > totalBudget ? totalBudget : leg1Budget;
  return {
    leg1Bps: limitFor(leg1Cap, shares),
    leg2Bps: limitFor(totalBudget > leg1Cap ? totalBudget - leg1Cap : 0n, shares),
  };
}

/** Caps a leg limit by the treasury's own on-chain price band (#368). */
export function capByPolicy(limitBps: bigint, maxBuyPriceBps: bigint | undefined): bigint {
  if (maxBuyPriceBps === undefined || maxBuyPriceBps <= 0n) return limitBps;
  return limitBps > maxBuyPriceBps ? maxBuyPriceBps : limitBps;
}

/**
 * The minimum average per-share price an unwind of `shares` bought for
 * `cost` may realize, as `limit_price_bps` for `sell_v2`: below it the unwind
 * dumps into a thin pool instead of deferring. `relaxBps` widens the floor by
 * an explicit per-attempt budget (`ARB_UNWIND_ACCEPT_LOSS` split across the
 * retry budget), never past zero.
 */
export function unwindLimitBps(cost: bigint, shares: bigint, floorBps: bigint, relaxBps = 0n): bigint {
  if (shares <= 0n || cost <= 0n) return 0n;
  const effective = floorBps > relaxBps ? floorBps - relaxBps : 0n;
  const minProceeds = (cost * effective) / BPS;
  return (minProceeds * BPS) / shares;
}

/** Minimum proceeds (stroops) an unwind must realize for the configured floor. */
export function unwindFloorProceeds(cost: bigint, floorBps: bigint, relaxBps = 0n): bigint {
  const effective = floorBps > relaxBps ? floorBps - relaxBps : 0n;
  return (cost * effective) / BPS;
}
