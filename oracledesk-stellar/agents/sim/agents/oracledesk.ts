/**
 * Our own strategies, run unmodified through the simulator:
 * `OracleDeskTrader` drives `planTrade` (the production per-candidate
 * decision, with the legacy fixed/edge path only under
 * `strategy: "legacy"`) and `OracleDeskMaker` wraps
 * `decideMarketProposal`, both acting through a simulated treasury. N
 * clones are N traders with their own treasuries and the same
 * `signalGroup`, so they see identical signals.
 */
import { BPS, calcBuy, MathError } from "../../core/fpmm.js";
import { evaluateExit, sizeExit, type ExitParams, type ExitSizingParams, type SellPolicy } from "../../core/exit.js";
import { inventoryOf } from "../../core/inventory.js";
import { decideMarketProposal, decideTrade, type MarketState } from "../../core/strategy.js";
import type { PoolView, SizingParams } from "../../core/sizing.js";
import { planTrade, type TradePlan } from "../../core/trade-plan.js";
import type { Rng } from "../rng.js";
import type { AgentContext, Observation, Order, SimAgent, SimTreasuryView } from "../types.js";

export interface OracleDeskTraderOptions {
  signalGroup: string;
  signalNoiseBps: number;
  minEdgeBps: number;
  tradeSize: bigint;
  /** Legacy sizing (#491): "fixed" always `tradeSize`; "edge": `tradeSize * |edge| / edgeScaleBps`,
   * capped at `tradeSize`. Only used with `strategy: "legacy"`. */
  sizing: "fixed" | "edge";
  edgeScaleBps?: number;
  /** `min_shares_out = quote * (1 - slippage)`; null sends 0 (no protection). */
  slippageBps: number | null;
  maxImpactBps?: number;
  /** "production" (default) runs `planTrade`; "legacy" keeps the fixed/edge path. */
  strategy?: "production" | "legacy";
  /** Kelly inputs for the production path; absent falls back to `decideTrade`. */
  sizingParams?: SizingParams;
  /** Belief uncertainty for the production path (bps). */
  uncertaintyBps?: bigint;
  /** Exit policy (#342); absent means buy-and-hold to resolution. */
  exit?: OracleDeskExitOptions;
}

export interface OracleDeskExitOptions {
  params: ExitParams;
  sizing: ExitSizingParams;
  policy: SellPolicy;
  /** Belief uncertainty passed to the edge-reversal rule (bps). */
  uncertaintyBps: bigint;
}

/** Per-(market, side) cost basis, reconciled from observed share changes. */
interface Book {
  shares: bigint;
  cost: bigint;
  lastExitAt?: bigint;
}

type Side = "Yes" | "No";

export class OracleDeskTrader implements SimAgent {
  constructor(
    readonly id: string,
    readonly treasury: string,
    private readonly ctx: AgentContext,
    private readonly o: OracleDeskTraderOptions,
  ) {}

  get account(): string {
    return this.treasury;
  }

  private readonly books = new Map<string, Book>();
  /** Buys sent last step, credited to the cost basis once their shares show up. */
  private pendingBuys: { marketId: number; outcome: Side; collateral: bigint }[] = [];

  private book(marketId: number, outcome: Side): Book {
    const k = `${marketId}:${outcome}`;
    let b = this.books.get(k);
    if (!b) this.books.set(k, (b = { shares: 0n, cost: 0n }));
    return b;
  }

  /**
   * Brings the books in line with the observed positions: a share increase
   * is a filled buy (costed at its collateral), a decrease is a sale (cost
   * removed pro rata). Reverted orders leave the shares, so the books, alone.
   */
  private reconcile(obs: Observation) {
    const filled = new Map<string, bigint>();
    for (const b of this.pendingBuys) {
      const k = `${b.marketId}:${b.outcome}`;
      filled.set(k, (filled.get(k) ?? 0n) + b.collateral);
    }
    this.pendingBuys = [];
    for (const [k, b] of this.books) {
      const [id, side] = k.split(":") as [string, Side];
      const p = obs.positions[Number(id)];
      const now = p ? (side === "Yes" ? p.yes : p.no) : 0n;
      if (now < b.shares) {
        b.cost = b.shares > 0n ? (b.cost * now) / b.shares : 0n;
      } else if (now > b.shares) {
        b.cost += filled.get(k) ?? 0n;
      }
      b.shares = now;
    }
    for (const [k, collateral] of filled) {
      if (this.books.has(k)) continue;
      const [id, side] = k.split(":") as [string, Side];
      const p = obs.positions[Number(id)];
      const now = p ? (side === "Yes" ? p.yes : p.no) : 0n;
      if (now > 0n) this.books.set(k, { shares: now, cost: collateral });
    }
  }

  private exits(obs: Observation, m: Observation["markets"][number], fair: number, x: OracleDeskExitOptions): Order[] {
    const pool = {
      reserveYes: m.reserveYes,
      reserveNo: m.reserveNo,
      feeBps: m.feeBps,
      setsMinted: m.setsMinted,
    };
    for (const outcome of ["Yes", "No"] as const) {
      const b = this.books.get(`${m.id}:${outcome}`);
      if (!b || b.shares <= 0n) continue;
      const decision = evaluateExit(
        {
          outcome,
          shares: b.shares,
          costBasis: b.cost,
          pool,
          fairBps: BigInt(fair),
          uncertaintyBps: x.uncertaintyBps,
          closeTime: m.closeTime,
          now: obs.t,
          lastExitAt: b.lastExitAt,
        },
        x.params,
      );
      if (decision.kind !== "exit") continue;
      const sized = sizeExit(pool, outcome, decision.sharesToSell, b.shares, BigInt(fair), x.policy, x.sizing, obs.t);
      if (sized.kind !== "sell") continue;
      b.lastExitAt = obs.t;
      // One exit per market per step, like the runtime.
      return [{
        kind: "sell",
        marketId: m.id,
        outcome,
        collateralOut: sized.sized.collateralOut,
        maxSharesIn: sized.sized.maxSharesIn,
        meta: { fairValueBps: fair, exit: 1 },
      }];
    }
    return [];
  }

  private cooling(marketId: number, now: bigint): boolean {
    const x = this.o.exit;
    if (!x) return false;
    return (["Yes", "No"] as const).some((o) => {
      const at = this.books.get(`${marketId}:${o}`)?.lastExitAt;
      return at !== undefined && now - at < x.params.cooldownSecs;
    });
  }

  /**
   * The production path (#491): `planTrade` over the treasury's caps,
   * holdings and the pool quote. Returns undefined when the plan skips or
   * the pool cannot quote the size — never a fallback to legacy sizing.
   */
  private productionBuy(m: Observation["markets"][number], state: MarketState, fair: number, view: SimTreasuryView): Order | undefined {
    const caps = view.caps(m.id);
    const maxTrade = caps.maxTrade < this.o.tradeSize ? caps.maxTrade : this.o.tradeSize;
    const pool: PoolView = {
      reserveYes: m.reserveYes,
      reserveNo: m.reserveNo,
      feeBps: m.feeBps,
      setsMinted: m.setsMinted,
    };
    let plan: TradePlan;
    try {
      plan = planTrade(
        { market: state, fairValueBps: fair, pool, holdings: view.holdings(m.id), caps: { ...caps, maxTrade } },
        {
          minEdgeBps: this.o.minEdgeBps,
          tradeSizeStroops: this.o.tradeSize,
          slippageBps: this.o.slippageBps === null ? BPS : BigInt(this.o.slippageBps),
          sizingParams: this.o.sizingParams,
          uncertaintyBps: this.o.uncertaintyBps,
          quote: (outcome, collateralIn) =>
            calcBuy(
              outcome === "Yes" ? m.reserveYes : m.reserveNo,
              outcome === "Yes" ? m.reserveNo : m.reserveYes,
              collateralIn,
              m.feeBps,
            ).sharesOut,
        },
      );
    } catch (err) {
      if (err instanceof MathError) return undefined; // an unquotable size, as the legacy path skipped it
      throw err;
    }
    if (plan.action !== "buy") return undefined;
    return {
      kind: "buy",
      marketId: m.id,
      outcome: plan.outcome,
      collateralIn: plan.collateralIn,
      minSharesOut: plan.minSharesOut,
      meta: {
        fairValueBps: fair,
        side: plan.outcome === "Yes" ? 1 : -1,
        ...(plan.decision.sizedBuy ? { binding: plan.decision.sizedBuy.binding } : {}),
      },
    };
  }

  act(obs: Observation): Order[] {
    const production = (this.o.strategy ?? "production") === "production";
    const view = production ? this.ctx.treasuryView?.(this.id) : undefined;
    // Legacy sizing exists only behind `strategy: "legacy"` (#491): a
    // production trader without a treasury view would silently describe a
    // trader that does not exist, which is exactly what this issue fixes.
    if (production && !view) {
      throw new Error(`OracleDeskTrader ${this.id}: strategy "production" requires AgentContext.treasuryView — pass strategy: "legacy" for fixed/edge sizing`);
    }
    const orders: Order[] = [];
    if (this.o.exit) this.reconcile(obs);
    for (const m of obs.markets) {
      const fair = this.ctx.signal(this.o.signalGroup, m.id, obs.t, this.o.signalNoiseBps);
      if (this.o.exit) {
        const sells = this.exits(obs, m, fair, this.o.exit);
        if (sells.length) {
          orders.push(...sells);
          continue;
        }
        if (this.cooling(m.id, obs.t)) continue;
      }
      const state: MarketState = {
        marketId: m.id,
        question: `sim market ${m.id}`,
        yesBps: Number(m.yesBps),
        closeTime: Number(m.closeTime),
        reserveYesStroops: m.reserveYes,
        reserveNoStroops: m.reserveNo,
        feeBps: Number(m.feeBps),
      };
      if (view) {
        const order = this.productionBuy(m, state, fair, view);
        if (order && order.kind === "buy") {
          orders.push(order);
          if (this.o.exit) this.pendingBuys.push({ marketId: m.id, outcome: order.outcome, collateral: order.collateralIn });
        }
        continue;
      }
      // Legacy (#491): fixed/edge sizing, the pre-planTrade path.
      const decision = decideTrade(state, fair, {
        minEdgeBps: this.o.minEdgeBps,
        tradeSizeStroops: this.o.tradeSize,
        maxImpactBps: this.o.maxImpactBps,
      });
      if (decision.action !== "buy" || !decision.outcome || !decision.collateralInStroops) continue;
      let size = decision.collateralInStroops;
      if (this.o.sizing === "edge") {
        const edge = BigInt(Math.abs(fair - state.yesBps));
        const scaled = (this.o.tradeSize * edge) / BigInt(this.o.edgeScaleBps ?? 2_000);
        size = scaled < size ? scaled : size;
      }
      if (size <= 0n) continue;
      const yes = decision.outcome === "Yes";
      let minSharesOut = 0n;
      if (this.o.slippageBps !== null) {
        try {
          const q = calcBuy(yes ? m.reserveYes : m.reserveNo, yes ? m.reserveNo : m.reserveYes, size, m.feeBps);
          minSharesOut = (q.sharesOut * (BPS - BigInt(this.o.slippageBps))) / BPS;
        } catch {
          continue;
        }
      }
      orders.push({
        kind: "buy",
        marketId: m.id,
        outcome: decision.outcome,
        collateralIn: size,
        minSharesOut,
        meta: { fairValueBps: fair, side: yes ? 1 : -1 },
      });
      if (this.o.exit) this.pendingBuys.push({ marketId: m.id, outcome: decision.outcome, collateral: size });
    }
    return orders;
  }
}

export interface OracleDeskMakerOptions {
  signalGroup: string;
  signalNoiseBps: number;
  everySteps: number;
  maxMarkets: number;
  confidenceThresholdBps: number;
  seed: bigint;
  closeIn: bigint;
}
export interface OracleDeskInventoryManagerOptions {
  maxDeltaBps: number;
  targetDeltaBps?: number;
}

export class OracleDeskMaker implements SimAgent {
  private steps = 0;
  private created = 0;

  constructor(
    readonly id: string,
    readonly treasury: string,
    private readonly ctx: AgentContext,
    private readonly o: OracleDeskMakerOptions,
  ) {}

  get account(): string {
    return this.treasury;
  }

  act(obs: Observation, _rng: Rng): Order[] {
    if (this.steps++ % this.o.everySteps !== 0 || this.created >= this.o.maxMarkets) return [];
    const fair = this.ctx.nextMarketSignal(this.o.signalGroup, obs.t, this.o.signalNoiseBps);
    const decision = decideMarketProposal(
      { summary: "sim signal", proposedQuestion: `sim market @${obs.t}`, fairValueBps: fair, source: this.id, observedAt: Number(obs.t) },
      { confidenceThresholdBps: this.o.confidenceThresholdBps, defaultSeedStroops: this.o.seed },
    );
    if (decision.action !== "propose_market") return [];
    this.created++;
    return [{ kind: "create", seed: decision.seedAmountStroops!, yesBps: BigInt(decision.initialYesBps!), closeIn: this.o.closeIn }];
  }
}

/** Sells creator seed shares when the treasury becomes directionally exposed. */
export class OracleDeskInventoryManager implements SimAgent {
  constructor(readonly id: string, readonly treasury: string, private readonly o: OracleDeskInventoryManagerOptions) {}
  get account(): string { return this.treasury; }
  act(obs: Observation): Order[] {
    return obs.markets.flatMap((m) => {
      if (m.creator !== this.treasury) return [];
      const p = obs.positions[m.id];
      if (!p) return [];
      const inv = inventoryOf({ pool: { reserveYes: m.reserveYes, reserveNo: m.reserveNo, feeBps: m.feeBps }, position: p, lpOwned: true, lpFees: 0n, costBasis: 1n });
      if (inv.delta === 0n || (inv.delta < 0n ? -inv.delta : inv.delta) * 10_000n <= BigInt(this.o.maxDeltaBps) * (inv.payoutYes > inv.payoutNo ? inv.payoutYes : inv.payoutNo)) return [];
      return [{ kind: "sellShares" as const, marketId: m.id, outcome: inv.delta > 0n ? "Yes" as const : "No" as const, shares: "all" as const }];
    });
  }
}
