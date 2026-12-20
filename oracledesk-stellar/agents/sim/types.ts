/** Agent-facing types of the simulator. */
import type { AgentRiskState } from "../core/risk.js";
import type { CapsView, Holdings } from "../core/sizing.js";
import type { Outcome, Position } from "./market.js";
import type { Rng } from "./rng.js";

export interface MarketView {
  id: number;
  yesBps: bigint;
  reserveYes: bigint;
  reserveNo: bigint;
  feeBps: bigint;
  closeTime: bigint;
  creator: string;
  /** Complete sets backing the pool (Kelly sizing and the `max_sets` binding). */
  setsMinted: bigint;
}

export interface Observation {
  t: bigint;
  /** Markets still open for trading at `t`, by id. */
  markets: ReadonlyArray<MarketView>;
  /** Orders already submitted this step (only shown to mempool watchers). */
  mempool: ReadonlyArray<PendingOrder>;
  /** The observing agent's collateral balance and positions. */
  balance: bigint;
  positions: Readonly<Record<number, Position>>;
}

export type Order = (
  | { kind: "buy"; marketId: number; outcome: Outcome; collateralIn: bigint; minSharesOut: bigint }
  | { kind: "sell"; marketId: number; outcome: Outcome; collateralOut: bigint; maxSharesIn: bigint }
  /** Client-side "sell N shares": converted at execution to the largest
   * `collateral_out` whose `calcSell` needs at most `shares`. */
  | { kind: "sellShares"; marketId: number; outcome: Outcome; shares: bigint | "all" }
  | { kind: "create"; seed: bigint; yesBps: bigint; closeIn: bigint }
) & {
  /** Sandwich placement relative to mempool index `victim` (sandwich policy only). */
  sandwich?: { victim: number; leg: "front" | "back" };
  /** Free-form values the engine records with the fill (e.g. fair value,
   * the SizingReport `binding` of a production buy). */
  meta?: Record<string, number | string>;
};

export type PendingOrder = Order & { agentId: string; seq: number };

/** One agent's treasury as the agent sees it at observation time (#491). */
export interface SimTreasuryView {
  /** Cap headrooms for a buy on `marketId`, windows advanced to now. */
  caps(marketId: number): CapsView;
  holdings(marketId: number): Holdings;
  /** The `AgentRiskState` the treasury would evaluate a buy against. */
  risk(marketId: number): AgentRiskState;
}

/** Privileged sim-only information an agent may be given at construction. */
export interface AgentContext {
  /** Noisy private estimate of market `marketId`'s latent p at `t`, in bps.
   * Agents passing the same `group` receive identical noise. */
  signal(group: string, marketId: number, t: bigint, noiseBps: number): number;
  /** Same, for the market the next `create` will open. */
  nextMarketSignal(group: string, t: bigint, noiseBps: number): number;
  /** The treasury behind `agentId`, read at the current sim time; absent
   * for contexts that do not model one (agents without a treasury). */
  treasuryView?(agentId: string): SimTreasuryView;
}

export interface SimAgent {
  id: string;
  /** Ledger account whose PnL this agent is judged on (its treasury, if any). */
  account: string;
  /** Treasury this agent trades through, if any. */
  treasury?: string;
  /** Sees the mempool and may sandwich (acts after everyone else). */
  watchesMempool?: boolean;
  act(obs: Observation, rng: Rng): Order[];
}
