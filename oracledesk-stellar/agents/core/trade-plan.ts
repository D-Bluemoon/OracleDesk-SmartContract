/**
 * The production per-candidate trade decision (#491), extracted from
 * `traderTask` so the simulator can run the same path: `decide` sizes the
 * trade (or falls back to the legacy fixed-size decision), `finalize`
 * completes a decision with the shares its collateral buys right now, and
 * `planTrade` composes them for synchronous callers whose quote is a plain
 * function (the simulator's `calcBuy`). Production quoting is async, so
 * `traderTask` awaits `adapter.quoteBuy` between `decide` and `finalize`.
 */
import { BPS } from "./fpmm.js";
import type { AgentBuyRiskAction } from "./risk.js";
import type { CapsView, Holdings, PoolView, SizingParams } from "./sizing.js";
import { decideTrade, decideTradeSized, type MarketState, type SizedTraderDecision } from "./strategy.js";

export interface TradeCandidateInput {
  market: MarketState;
  fairValueBps: number;
  uncertaintyBps?: bigint;
  pool?: PoolView;
  holdings?: Holdings;
  caps?: CapsView;
}

export interface TradePlanDeps {
  minEdgeBps: number;
  tradeSizeStroops: bigint;
  slippageBps: bigint;
  sizingParams?: SizingParams;
  uncertaintyBps?: bigint;
  /** Shares `collateralIn` buys against the current pool: sync in the sim
   * (`calcBuy`), adapter-backed in production. */
  quote: (outcome: "Yes" | "No", collateralIn: bigint) => bigint;
}

export type TradePlan =
  | { action: "skip"; reasoning: string; decision: SizedTraderDecision }
  | {
      action: "buy";
      outcome: "Yes" | "No";
      collateralIn: bigint;
      minSharesOut: bigint;
      limitPriceBps: number;
      risk: AgentBuyRiskAction;
      decision: SizedTraderDecision;
    };

/** A decision plus everything `finalize` needs to complete it. */
export interface TradeDecided {
  decision: SizedTraderDecision;
  fairValueBps: number;
  slippageBps: bigint;
}

/**
 * The decision half: sized when the candidate carries a pool, holdings,
 * caps and `sizingParams` (production), else the legacy fixed-size
 * decision. Pure and synchronous; the quote is taken later by `finalize`.
 */
export function decide(c: TradeCandidateInput, deps: TradePlanDeps): TradeDecided {
  const sized = c.pool && c.holdings && c.caps && deps.sizingParams
    ? decideTradeSized(
        c.market,
        c.pool,
        c.holdings,
        c.caps,
        {
          fairYesBps: BigInt(c.fairValueBps),
          uncertaintyBps: c.uncertaintyBps ?? deps.uncertaintyBps ?? 0n,
        },
        deps.sizingParams,
        deps.minEdgeBps,
      )
    : undefined;
  const decision = sized ?? decideTrade(c.market, c.fairValueBps, {
    minEdgeBps: deps.minEdgeBps,
    tradeSizeStroops: deps.tradeSizeStroops,
  });
  return { decision, fairValueBps: c.fairValueBps, slippageBps: deps.slippageBps };
}

/** The quote half: completes a decision with the order and risk payload. */
export function finalize(d: TradeDecided, quoted: bigint): TradePlan {
  const decision = d.decision;
  if (decision.action === "skip") {
    return { action: "skip", reasoning: decision.reasoning, decision };
  }
  const outcome = decision.outcome!;
  const collateralIn = decision.collateralInStroops!;
  const minSharesOut = decision.sizedBuy?.minSharesOut ?? (quoted * (BPS - d.slippageBps)) / BPS;
  const limitPriceBps = decision.sizing
    ? Number(decision.sizing.inputs.targetBps)
    : outcome === "Yes" ? d.fairValueBps : Number(BPS) - d.fairValueBps;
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

/** `decide` + `quote` + `finalize`, for synchronous callers (the simulator). */
export function planTrade(c: TradeCandidateInput, deps: TradePlanDeps): TradePlan {
  const decided = decide(c, deps);
  if (decided.decision.action === "skip") {
    return { action: "skip", reasoning: decided.decision.reasoning, decision: decided.decision };
  }
  const quoted = deps.quote(decided.decision.outcome!, decided.decision.collateralInStroops!);
  return finalize(decided, quoted);
}
