/**
 * Deterministic discrete-time simulation of OracleDesk markets. Each step:
 * latent probabilities move; every agent observes the open markets and
 * submits orders (mempool watchers act last, seeing the others' orders);
 * orders execute in policy order against the market-core / treasury
 * mirrors, reverts are recorded rather than thrown; markets past close are
 * resolved or voided from their latent process and fully settled. After
 * the last step every remaining market is closed, then per-market and
 * global collateral conservation are asserted.
 */
import { calcSell, priceYesBps } from "../core/fpmm.js";
import type { SizingParams } from "../core/sizing.js";
import { InformedTrader } from "./agents/informed.js";
import { NoiseTrader } from "./agents/noise.js";
import { OracleDeskInventoryManager, OracleDeskMaker, OracleDeskTrader, type OracleDeskExitOptions } from "./agents/oracledesk.js";
import { Sandwicher } from "./agents/sandwicher.js";
import { InvariantError, Ledger, SimContractError, SimMarketCore, sortedHolders, type MarketData, type Outcome } from "./market.js";
import { LatentProcess, type OutcomeConfig, type Resolution } from "./outcomes.js";
import { Rng } from "./rng.js";
import { CAP_ERRORS, RISK_ERRORS, SimTreasury, type CapStats } from "./treasury.js";
import type { AgentContext, MarketView, Observation, Order, PendingOrder, SimAgent } from "./types.js";

// ─── configuration ──────────────────────────────────────────────────────────

/** Amounts are decimal strings in stroops (JSON has no bigint). */
type Amount = string;

export type AgentConfig =
  | { type: "noise"; id: string; count?: number; balance: Amount; activity: number; minTrade: Amount; maxTrade: Amount; sellProb?: number }
  | { type: "informed"; id: string; count?: number; balance: Amount; activity: number; noiseBps: number; minEdgeBps: number; tradeSize: Amount; slippageBps?: number }
  | { type: "sandwicher"; id: string; count?: number; balance: Amount; minVictim: Amount; frontSize: Amount; aggression?: number }
  | {
      type: "oracledesk-trader";
      id: string;
      count?: number;
      treasury: TreasuryConfig;
      signalGroup?: string;
      signalNoiseBps: number;
      minEdgeBps: number;
      tradeSize: Amount;
      /** "production" (default) runs `planTrade`; "legacy" keeps fixed/edge sizing (#491). */
      strategy?: "production" | "legacy";
      /** Legacy sizing only; ignored under `strategy: "production"`. */
      sizing?: "fixed" | "edge";
      edgeScaleBps?: number;
      slippageBps?: number | null;
      maxImpactBps?: number;
      /** Kelly inputs for production sizing (strings; defaults match `core/config.ts`). */
      sizingParams?: SizingParamsConfig;
      /** Belief uncertainty for production sizing in bps (default 500). */
      uncertaintyBps?: number;
      /** Exit policy (#342); omit (or `enabled: false`) for buy-and-hold. */
      exit?: ExitPolicyConfig;
    }
  | {
      type: "oracledesk-maker";
      id: string;
      count?: number;
      treasury: TreasuryConfig;
      signalGroup?: string;
      signalNoiseBps: number;
      everySteps: number;
      maxMarkets: number;
      confidenceThresholdBps: number;
      seed: Amount;
      closeInSteps: number;
    }
  | { type: "oracledesk-inventory"; id: string; count?: number; treasury: TreasuryConfig; maxDeltaBps: number; targetDeltaBps?: number };

export interface TreasuryConfig {
  balance: Amount;
  maxTrade: Amount;
  maxMarket: Amount;
  maxDaily: Amount;
  maxSeed?: Amount;
  agentMaxTrade?: Amount;
  agentMaxDaily?: Amount;
  /** `max_net_exposure`; default `max_market × 128`. */
  maxNetExposure?: Amount;
  /** Price policy for the risk mirror; permissive when absent (#491). */
  price?: { maxBuyPriceBps?: number; minSellPriceBps?: number; maxImpactBps?: number; maxSlippageBps?: number };
}

export interface SizingParamsConfig {
  kellyFractionNumerator: Amount;
  kellyFractionDenominator: Amount;
  bufferBps: Amount;
  slippageBps: Amount;
  minTradeStroops: Amount;
}

export interface SimConfig {
  name: string;
  steps: number;
  stepSeconds: number;
  feeBps: number;
  /** Share of each fee kept by the protocol (rest accrues to the LP). */
  protocolShareBps?: number;
  /** Flat cost per submitted order, charged even on revert. */
  txCost?: Amount;
  /** Initial markets seeded at t0 by the `lp` account. */
  markets: { initial: number; seed: Amount; closeInSteps: number; lpPriceNoiseBps?: number };
  outcome: OutcomeConfig;
  /** "shuffle" (default) or "sandwich" (watchers' legs wrap their victim). */
  policy?: "shuffle" | "sandwich";
  agents: AgentConfig[];
}

// ─── results ────────────────────────────────────────────────────────────────

export interface MarketResult {
  id: number;
  creator: string;
  resolution: Resolution;
  /** Last pool price before close (bps) and the latent p at close. */
  finalPriceBps: number;
  finalLatentP: number;
  lpPnl: bigint;
  feesSwept: bigint;
  dust: bigint;
  meanAbsMispricingBps: number;
}

/** Per-agent fills, SizingReport bindings and revert codes (#491). */
export interface AgentRunStats {
  /** Successful buys. */
  trades: number;
  /** Total collateral of those buys (stroops). */
  totalSize: bigint;
  /** `SizedBuy.binding` histogram of production buys. */
  bindings: Record<string, number>;
  /** `RISK_ERRORS` reverts thrown for this agent's orders. */
  riskViolations: Record<string, number>;
  /** `CAP_ERRORS` reverts thrown for this agent's orders. */
  capErrors: Record<string, number>;
}

export interface RunResult {
  name: string;
  seed: string;
  config: SimConfig;
  /** Per ledger account: final - initial collateral. */
  pnl: Record<string, bigint>;
  /** Which agent ids report into which account. */
  accounts: Record<string, string[]>;
  markets: MarketResult[];
  caps: Record<string, CapStats>;
  /** Per-agent trade and revert statistics (#491). */
  agents: Record<string, AgentRunStats>;
  reverts: Record<string, number>;
  fills: number;
  /** Signed amount OracleDesk buys pushed the price past their own fair value (bps). */
  overshootBps: number[];
  txCosts: bigint;
  /** Unfunded sink accounts: swept protocol fees and flat tx costs. */
  sinks: { protocol: bigint; network: bigint };
  lpLoss: bigint;
  hedgeCost: bigint;
  maxDrawdown: bigint;
}

const LP = "lp";
const PROTOCOL = "protocol";
const NETWORK = "network";

const bi = (s: Amount | undefined, fallback = 0n): bigint => (s === undefined ? fallback : BigInt(s));
const clampBps = (x: number) => Math.min(9_900, Math.max(100, Math.round(x)));

/**
 * Execution order of one step's orders: a random shuffle; under the
 * "sandwich" policy each watcher's front leg is placed immediately before
 * its victim (`sandwich.victim` = the victim's `seq`) and the back leg
 * immediately after.
 */
export function executionOrder(pending: PendingOrder[], policy: "shuffle" | "sandwich", rng: Rng): PendingOrder[] {
  const plain = rng.shuffle(pending.filter((o) => !o.sandwich || policy !== "sandwich"));
  if (policy !== "sandwich") return plain;
  const out: PendingOrder[] = [];
  for (const o of plain) {
    const legs = pending.filter((s) => s.sandwich && s.sandwich.victim === o.seq);
    out.push(...legs.filter((s) => s.sandwich!.leg === "front"), o, ...legs.filter((s) => s.sandwich!.leg === "back"));
  }
  return out;
}

export interface RunOptions {
  /** Assert invariants after every mutation (default true). */
  checkInvariants?: boolean;
}

/** Mirrors `EXIT_*` in `core/config.ts`; bps and seconds as plain numbers. */
export interface ExitPolicyConfig {
  enabled?: boolean;
  takeProfitBps?: number;
  stopLossBps?: number;
  reversalBps?: number;
  preCloseSecs?: number;
  preCloseKeepBps?: number;
  hysteresisBps?: number;
  cooldownSecs?: number;
  impactMarginBps?: number;
  minExit?: Amount;
  limitToleranceBps?: number;
  uncertaintyBps?: number;
  /** Treasury sell policy the sizer honours. */
  maxImpactBps?: number;
  maxSlippageBps?: number;
  minSellPriceBps?: number;
}

/** Production Kelly inputs for a trader config (#491); defaults match `core/config.ts`. */
function sizingParamsOf(c: SizingParamsConfig | undefined, slippageBps: number | null | undefined): SizingParams {
  return {
    kellyFractionNumerator: bi(c?.kellyFractionNumerator, 1n),
    kellyFractionDenominator: bi(c?.kellyFractionDenominator, 4n),
    bufferBps: bi(c?.bufferBps, 25n),
    slippageBps: c?.slippageBps !== undefined ? bi(c.slippageBps) : BigInt(slippageBps ?? 50),
    minTradeStroops: bi(c?.minTradeStroops, 1_000_000n),
  };
}

function exitOptions(c: ExitPolicyConfig | undefined): OracleDeskExitOptions | undefined {
  if (!c || c.enabled === false) return undefined;
  const n = (v: number | undefined, d: number) => BigInt(v ?? d);
  return {
    params: {
      takeProfitBps: n(c.takeProfitBps, 2_500),
      stopLossBps: n(c.stopLossBps, 2_000),
      reversalBps: n(c.reversalBps, 300),
      preCloseSecs: n(c.preCloseSecs, 1_800),
      preCloseKeepFraction: n(c.preCloseKeepBps, 5_000),
      hysteresisBps: n(c.hysteresisBps, 200),
      cooldownSecs: n(c.cooldownSecs, 600),
    },
    sizing: {
      impactMarginBps: n(c.impactMarginBps, 50),
      minExitStroops: BigInt(c.minExit ?? "1000000"),
      limitToleranceBps: n(c.limitToleranceBps, 200),
      deadlineSecs: 300n,
    },
    policy: {
      maxImpactBps: n(c.maxImpactBps, 500),
      maxSlippageBps: n(c.maxSlippageBps, 100),
      minSellPriceBps: n(c.minSellPriceBps, 0),
    },
    uncertaintyBps: n(c.uncertaintyBps, 300),
  };
}

export function runSimulation(config: SimConfig, seed: bigint, opts: RunOptions = {}): RunResult {
  return new World(config, seed, opts).run();
}

class World {
  private readonly ledger = new Ledger();
  private readonly core: SimMarketCore;
  private readonly rng: Rng;
  private readonly agents: SimAgent[] = [];
  private readonly agentRngs = new Map<string, Rng>();
  private readonly treasuries = new Map<string, SimTreasury>();
  private readonly treasuryOf = new Map<string, SimTreasury>();
  private readonly latent: LatentProcess[] = [];
  private readonly initial = new Map<string, bigint>();
  private readonly lastPrice: number[] = [];
  private readonly mispricing: { sum: number; n: number }[] = [];
  private readonly resolutions = new Map<number, { resolution: Resolution; latent: number }>();
  private readonly reverts: Record<string, number> = {};
  private readonly agentStats = new Map<string, AgentRunStats>();
  private readonly overshoot: number[] = [];
  private fills = 0;
  private txCosts = 0n;
  private peakEquity = -1n;
  private drawdown = 0n;
  private t = 0n;
  private readonly stepSeconds: bigint;

  constructor(
    private readonly config: SimConfig,
    private readonly seed: bigint,
    opts: RunOptions,
  ) {
    this.rng = new Rng(seed);
    this.stepSeconds = BigInt(config.stepSeconds);
    this.core = new SimMarketCore(this.ledger, {
      feeBps: BigInt(config.feeBps),
      protocolShareBps: BigInt(config.protocolShareBps ?? 10_000),
      feeRecipient: PROTOCOL,
      checkInvariants: opts.checkInvariants,
    });
    this.buildAgents();
  }

  // ── setup ──

  private fund(account: string, amount: bigint) {
    this.ledger.mint(account, amount);
    this.initial.set(account, (this.initial.get(account) ?? 0n) + amount);
  }

  private context(): AgentContext {
    return {
      signal: (group, marketId, t, noiseBps) => this.signal(group, marketId, t, noiseBps),
      nextMarketSignal: (group, t, noiseBps) => this.signal(group, this.core.markets.length, t, noiseBps),
      treasuryView: (agentId) => {
        const tr = this.treasuryOf.get(agentId);
        if (!tr) throw new Error(`agent ${agentId} has no treasury`);
        const now = this.t;
        return {
          caps: (marketId) => tr.capsView(agentId, marketId, now),
          holdings: (marketId) => tr.holdings(marketId),
          risk: (marketId) => tr.riskState(agentId, marketId, now),
        };
      },
    };
  }

  private latentFor(id: number): LatentProcess {
    while (this.latent.length <= id) {
      const mid = this.latent.length;
      this.latent.push(new LatentProcess(this.config.outcome, this.rng.fork(`market:${mid}`)));
    }
    return this.latent[id]!;
  }

  private signal(group: string, marketId: number, t: bigint, noiseBps: number): number {
    const noise = this.rng.fork(`signal:${group}:${marketId}:${t}`).normal() * noiseBps;
    return clampBps(this.latentFor(marketId).p * 10_000 + noise);
  }

  private treasury(account: string, cfg: TreasuryConfig, agentId: string): SimTreasury {
    const tr = new SimTreasury(
      account,
      this.ledger,
      this.core,
      { maxTrade: bi(cfg.maxTrade), maxMarket: bi(cfg.maxMarket), maxDaily: bi(cfg.maxDaily), maxSeed: cfg.maxSeed ? bi(cfg.maxSeed) : undefined },
      { [agentId]: { maxTrade: bi(cfg.agentMaxTrade ?? cfg.maxTrade), maxDaily: bi(cfg.agentMaxDaily ?? cfg.maxDaily) } },
      {
        price: cfg.price
          ? {
              maxBuyPriceBps: BigInt(cfg.price.maxBuyPriceBps ?? 10_000),
              minSellPriceBps: BigInt(cfg.price.minSellPriceBps ?? 0),
              maxImpactBps: BigInt(cfg.price.maxImpactBps ?? 10_000),
              maxSlippageBps: BigInt(cfg.price.maxSlippageBps ?? 10_000),
            }
          : undefined,
        maxNetExposure: cfg.maxNetExposure !== undefined ? bi(cfg.maxNetExposure) : undefined,
      },
    );
    this.treasuries.set(account, tr);
    this.fund(account, bi(cfg.balance));
    return tr;
  }

  private buildAgents() {
    const ctx = this.context();
    for (const a of this.config.agents) {
      const count = a.count ?? 1;
      for (let i = 0; i < count; i++) {
        const id = count > 1 ? `${a.id}-${i + 1}` : a.id;
        let agent: SimAgent;
        switch (a.type) {
          case "noise":
            agent = new NoiseTrader(id, { activity: a.activity, minTrade: bi(a.minTrade), maxTrade: bi(a.maxTrade), sellProb: a.sellProb ?? 0.3 });
            this.fund(id, bi(a.balance));
            break;
          case "informed":
            agent = new InformedTrader(id, ctx, {
              activity: a.activity,
              noiseBps: a.noiseBps,
              minEdgeBps: a.minEdgeBps,
              tradeSize: bi(a.tradeSize),
              slippageBps: a.slippageBps ?? 100,
            });
            this.fund(id, bi(a.balance));
            break;
          case "sandwicher":
            agent = new Sandwicher(id, { minVictim: bi(a.minVictim), frontSize: bi(a.frontSize), aggression: a.aggression ?? 1 });
            this.fund(id, bi(a.balance));
            break;
          case "oracledesk-trader": {
            const tr = this.treasury(`treasury:${id}`, a.treasury, id);
            agent = new OracleDeskTrader(id, tr.account, ctx, {
              signalGroup: a.signalGroup ?? id,
              signalNoiseBps: a.signalNoiseBps,
              minEdgeBps: a.minEdgeBps,
              tradeSize: bi(a.tradeSize),
              strategy: a.strategy ?? "production",
              sizing: a.sizing ?? "fixed",
              edgeScaleBps: a.edgeScaleBps,
              slippageBps: a.slippageBps === undefined ? 50 : a.slippageBps,
              maxImpactBps: a.maxImpactBps,
              sizingParams: sizingParamsOf(a.sizingParams, a.slippageBps),
              uncertaintyBps: BigInt(a.uncertaintyBps ?? 500),
              exit: exitOptions(a.exit),
            });
            this.treasuryOf.set(id, tr);
            break;
          }
          case "oracledesk-maker": {
            const tr = this.treasury(`treasury:${id}`, a.treasury, id);
            agent = new OracleDeskMaker(id, tr.account, ctx, {
              signalGroup: a.signalGroup ?? id,
              signalNoiseBps: a.signalNoiseBps,
              everySteps: a.everySteps,
              maxMarkets: a.maxMarkets,
              confidenceThresholdBps: a.confidenceThresholdBps,
              seed: bi(a.seed),
              closeIn: BigInt(a.closeInSteps) * this.stepSeconds,
            });
            this.treasuryOf.set(id, tr);
            break;
          }
          case "oracledesk-inventory": {
            const tr = this.treasury(`treasury:${id}`, a.treasury, id);
            agent = new OracleDeskInventoryManager(id, tr.account, { maxDeltaBps: a.maxDeltaBps, targetDeltaBps: a.targetDeltaBps });
            this.treasuryOf.set(id, tr);
            break;
          }
        }
        if (this.agentRngs.has(id)) throw new Error(`duplicate agent id ${id}`);
        this.agents.push(agent);
        this.agentRngs.set(id, this.rng.fork(`agent:${id}`));
      }
    }
    this.agents.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  }

  private seedInitialMarkets() {
    const m = this.config.markets;
    const seed = bi(m.seed);
    this.fund(LP, seed * BigInt(m.initial));
    const priceRng = this.rng.fork("lp-prices");
    for (let i = 0; i < m.initial; i++) {
      const p = this.latentFor(i).p;
      const yesBps = clampBps(p * 10_000 + priceRng.normal() * (m.lpPriceNoiseBps ?? 0));
      this.core.createMarket(LP, seed, BigInt(yesBps), this.t + BigInt(m.closeInSteps) * this.stepSeconds, this.t);
    }
  }

  // ── stepping ──

  private views(): MarketView[] {
    return this.core.markets
      .filter((m) => m.status === "Open" && this.t < m.closeTime)
      .map((m) => ({
        id: m.id,
        yesBps: this.core.priceYes(m.id),
        reserveYes: m.reserveYes,
        reserveNo: m.reserveNo,
        feeBps: m.feeBps,
        closeTime: m.closeTime,
        creator: m.creator,
        setsMinted: m.setsMinted,
      }));
  }

  private observe(agent: SimAgent, markets: MarketView[], mempool: PendingOrder[]): Observation {
    const positions: Record<number, { yes: bigint; no: bigint }> = {};
    for (const m of this.core.markets) {
      const p = m.positions[agent.account];
      if (p && (p.yes > 0n || p.no > 0n)) positions[m.id] = { ...p };
    }
    return {
      t: this.t,
      markets,
      mempool: agent.watchesMempool ? mempool : [],
      balance: this.ledger.balance(agent.account),
      positions,
    };
  }

  private collect(): PendingOrder[] {
    const markets = this.views();
    const pending: PendingOrder[] = [];
    let seq = 0;
    for (const watchers of [false, true]) {
      const snapshot = [...pending];
      for (const agent of this.agents) {
        if (Boolean(agent.watchesMempool) !== watchers) continue;
        for (const order of agent.act(this.observe(agent, markets, snapshot), this.agentRngs.get(agent.id)!)) {
          pending.push({ ...order, agentId: agent.id, seq: seq++ });
        }
      }
    }
    return pending;
  }

  private order(pending: PendingOrder[]): PendingOrder[] {
    return executionOrder(pending, this.config.policy ?? "shuffle", this.rng.fork(`order:${this.t}`));
  }

  private sellCollateralFor(m: MarketData, outcome: Outcome, shares: bigint): bigint {
    // Client-side "sell N shares": the largest collateral_out whose exact
    // calcSell needs at most `shares` (binary search over the real math).
    const yes = outcome === "Yes";
    const [rSold, rOther] = yes ? [m.reserveYes, m.reserveNo] : [m.reserveNo, m.reserveYes];
    const ok = (out: bigint) => {
      try {
        return calcSell(rSold, rOther, out, m.feeBps).sharesIn <= shares;
      } catch {
        return false;
      }
    };
    let lo = 0n;
    let hi = rOther;
    while (lo < hi) {
      const mid = (lo + hi + 1n) / 2n;
      if (ok(mid)) lo = mid;
      else hi = mid - 1n;
    }
    return lo;
  }

  private execute(o: PendingOrder) {
    const agent = this.agents.find((a) => a.id === o.agentId)!;
    const tr = this.treasuryOf.get(o.agentId);
    const txCost = bi(this.config.txCost);
    try {
      if (txCost > 0n) {
        this.ledger.transfer(agent.account, NETWORK, txCost);
        this.txCosts += txCost;
      }
      switch (o.kind) {
        case "buy":
          if (tr) tr.agentBuy(o.agentId, o.marketId, o.outcome, o.collateralIn, o.minSharesOut, this.t);
          else this.core.buy(agent.account, o.marketId, o.outcome, o.collateralIn, o.minSharesOut, this.t);
          break;
        case "sell":
          if (tr) tr.agentSell(o.agentId, o.marketId, o.outcome, o.collateralOut, o.maxSharesIn, this.t);
          else this.core.sell(agent.account, o.marketId, o.outcome, o.collateralOut, o.maxSharesIn, this.t);
          break;
        case "sellShares": {
          const m = this.core.market(o.marketId);
          const held = m.positions[agent.account]?.[o.outcome === "Yes" ? "yes" : "no"] ?? 0n;
          const shares = o.shares === "all" ? held : o.shares;
          if (shares <= 0n) throw new SimContractError("InsufficientShares");
          const out = this.sellCollateralFor(m, o.outcome, shares);
          if (out <= 0n) throw new SimContractError("InvalidAmount");
          if (tr) tr.agentSell(o.agentId, o.marketId, o.outcome, out, shares, this.t);
          else this.core.sell(agent.account, o.marketId, o.outcome, out, shares, this.t);
          break;
        }
        case "create": {
          const close = this.t + o.closeIn;
          const id = tr
            ? tr.agentCreateMarket(o.agentId, o.seed, o.yesBps, close, this.t)
            : this.core.createMarket(agent.account, o.seed, o.yesBps, close, this.t);
          this.latentFor(id);
          break;
        }
      }
      this.fills++;
      if (o.kind === "buy") {
        const s = this.statsFor(o.agentId);
        s.trades++;
        s.totalSize += o.collateralIn;
        const binding = o.meta?.binding;
        if (typeof binding === "string") s.bindings[binding] = (s.bindings[binding] ?? 0) + 1;
      }
      if (o.kind === "buy" && typeof o.meta?.fairValueBps === "number") {
        const post = Number(this.core.priceYes(o.marketId));
        const side = typeof o.meta.side === "number" ? o.meta.side : 1;
        this.overshoot.push(side * (post - o.meta.fairValueBps));
      }
    } catch (err) {
      if (!(err instanceof SimContractError)) throw err;
      const key = `${o.kind}:${err.code}`;
      this.reverts[key] = (this.reverts[key] ?? 0) + 1;
      if ((RISK_ERRORS as readonly string[]).includes(err.code)) {
        const s = this.statsFor(o.agentId);
        s.riskViolations[err.code] = (s.riskViolations[err.code] ?? 0) + 1;
      } else if ((CAP_ERRORS as readonly string[]).includes(err.code)) {
        const s = this.statsFor(o.agentId);
        s.capErrors[err.code] = (s.capErrors[err.code] ?? 0) + 1;
      }
    }
  }

  private statsFor(agentId: string): AgentRunStats {
    let s = this.agentStats.get(agentId);
    if (!s) this.agentStats.set(agentId, (s = { trades: 0, totalSize: 0n, bindings: {}, riskViolations: {}, capErrors: {} }));
    return s;
  }

  private recordPrices() {
    for (const m of this.core.markets) {
      if (m.status !== "Open" || this.t >= m.closeTime) continue;
      const price = Number(this.core.priceYes(m.id));
      this.lastPrice[m.id] = price;
      const acc = (this.mispricing[m.id] ??= { sum: 0, n: 0 });
      acc.sum += Math.abs(price - this.latentFor(m.id).p * 10_000);
      acc.n++;
    }
  }

  /**
   * Mark-to-market equity of every OracleDesk treasury (cash plus open
   * positions at the pool's mid price), for `maxDrawdown`.
   */
  private trackEquity() {
    if (this.treasuries.size === 0) return;
    let equity = 0n;
    for (const account of this.treasuries.keys()) {
      equity += this.ledger.balance(account);
      for (const m of this.core.markets) {
        if (m.status !== "Open") continue;
        const p = m.positions[account];
        if (!p) continue;
        const yes = priceYesBps(m.reserveYes, m.reserveNo);
        equity += (p.yes * yes + p.no * (10_000n - yes)) / 10_000n;
      }
    }
    if (equity > this.peakEquity) this.peakEquity = equity;
    else if (this.peakEquity - equity > this.drawdown) this.drawdown = this.peakEquity - equity;
  }

  /** Resolves or voids every open market past close, then settles it fully. */
  private closeDue() {
    for (const m of this.core.markets) {
      if (m.status !== "Open" || this.t < m.closeTime) continue;
      const process = this.latentFor(m.id);
      const resolution = process.resolve();
      this.resolutions.set(m.id, { resolution, latent: process.p });
      if (resolution === "void") this.core.voidMarket(m.id);
      else this.core.resolve(m.id, resolution === "yes" ? "Yes" : "No", this.t);
      for (const holder of sortedHolders(m)) {
        const p = this.core.market(m.id).positions[holder]!;
        if (p.yes > 0n || p.no > 0n) this.core.redeem(holder, m.id);
      }
      this.core.claimPoolRemainder(m.id);
      this.core.sweepFees(m.id);
    }
  }

  run(): RunResult {
    this.seedInitialMarkets();
    for (let step = 0; step < this.config.steps; step++) {
      this.t += this.stepSeconds;
      for (const m of this.core.markets) if (m.status === "Open" && this.t < m.closeTime) this.latentFor(m.id).step();
      for (const o of this.order(this.collect())) this.execute(o);
      this.core.checkLedger();
      this.recordPrices();
      this.closeDue();
      this.trackEquity();
    }
    // Fast-forward past every remaining close and settle.
    for (const m of this.core.markets) if (m.closeTime > this.t) this.t = m.closeTime;
    this.closeDue();
    this.assertConservation();
    return this.result();
  }

  private assertConservation() {
    this.core.checkLedger();
    let funded = 0n;
    for (const v of this.initial.values()) funded += v;
    if (this.ledger.total() !== funded) throw new InvariantError(`ledger total ${this.ledger.total()} != funded ${funded}`);
    for (const m of this.core.markets) {
      if (m.status === "Open" || !m.lpClaimed) throw new InvariantError(`market ${m.id} not settled at end of run`);
      const f = m.flows;
      const out = f.soldOut + f.redeemed + f.poolClaim + f.lpFeesClaimed + f.feesSwept;
      // deposits == payouts + fees + dust (+ remaining, which is the dust once settled)
      if (f.deposited !== out + m.balance) {
        throw new InvariantError(`market ${m.id}: deposited ${f.deposited} != paid ${out} + remaining ${m.balance}`);
      }
      if (m.balance < 0n) throw new InvariantError(`market ${m.id}: paid out more than deposited`);
    }
  }

  private result(): RunResult {
    const pnl: Record<string, bigint> = {};
    for (const account of [...this.initial.keys()].sort()) pnl[account] = this.ledger.balance(account) - this.initial.get(account)!;
    const accounts: Record<string, string[]> = { [LP]: ["lp"] };
    for (const a of this.agents) (accounts[a.account] ??= []).push(a.id);
    const caps: Record<string, CapStats> = {};
    for (const [account, tr] of [...this.treasuries.entries()].sort()) caps[account] = structuredClone(tr.stats);
    const agents: Record<string, AgentRunStats> = {};
    for (const id of [...this.agentStats.keys()].sort()) agents[id] = structuredClone(this.agentStats.get(id)!);
    const markets: MarketResult[] = this.core.markets.map((m) => {
      const r = this.resolutions.get(m.id)!;
      const kind = r.resolution;
      // LP view: pool remainder + LP fees + the seed's leftover shares at settlement - seed.
      const seedShares = kind === "yes" ? m.seedCreatorYes : kind === "no" ? m.seedCreatorNo : (m.seedCreatorYes + m.seedCreatorNo) / 2n;
      const mis = this.mispricing[m.id];
      return {
        id: m.id,
        creator: m.creator,
        resolution: kind,
        finalPriceBps: this.lastPrice[m.id] ?? 0,
        finalLatentP: r.latent,
        lpPnl: m.flows.poolClaim + m.flows.lpFeesClaimed + seedShares - m.seed,
        feesSwept: m.flows.feesSwept,
        dust: m.balance,
        meanAbsMispricingBps: mis && mis.n ? mis.sum / mis.n : 0,
      };
    });
    return {
      name: this.config.name,
      seed: this.seed.toString(),
      config: this.config,
      pnl,
      accounts,
      markets,
      caps,
      agents,
      reverts: Object.fromEntries(Object.entries(this.reverts).sort()),
      fills: this.fills,
      overshootBps: this.overshoot,
      txCosts: this.txCosts,
      sinks: { protocol: this.ledger.balance(PROTOCOL), network: this.ledger.balance(NETWORK) },
      lpLoss: markets.reduce((a, m) => a + (m.lpPnl < 0n ? -m.lpPnl : 0n), 0n),
      hedgeCost: 0n,
      maxDrawdown: this.drawdown,
    };
  }
}
