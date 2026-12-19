/**
 * Off-chain mirror of contracts/treasury's cap semantics, one instance per
 * OracleDesk deployment (each with its own ledger account).
 *
 * Mirrored exactly: `check_trade_size` (per-agent and global `max_trade`,
 * `TradeCapExceeded`) before the market-core call; then `reserve_capacity`
 * after it — lifetime per-market `max_market` (`MarketCapExceeded`), the
 * global and per-agent sliding daily windows (25 hourly buckets advanced by
 * *sim* time: `DailyCapExceeded`, `AgentDailyCapExceeded`) — with the whole
 * invocation, market mutation included, reverted when a cap fails, as
 * Soroban atomicity does. `agent_sell` is uncapped. The creation seed cap
 * (`max_seed`) is checked up front.
 *
 * Buys and creates then run `evaluateAgentRisk` (core/risk.ts, the shared
 * treasury risk mirror) before the market mutation: the price band /
 * slippage-floor / impact checks of `do_agent_buy` (a `price` policy,
 * permissive by default), `max_net_exposure` (`maxNetExposure`, default
 * `max_market × 128`) and the creation-policy gates. A violation reverts
 * with a stable `SimContractError` code derived from its message —
 * `PriceBandExceeded`, `SlippageFloor`, `NetExposureExceeded`,
 * `CreationPolicy`, or the existing cap codes — counted as cap bindings
 * only when it is one of those caps. The sim knows every input, so
 * `unverifiable` is always empty. Window bookkeeping stays here.
 *
 * Not mirrored (see docs/simulation.md): pause/drawdown state,
 * queue-reserved capital (always zero in the sim), yield/Blend recall,
 * creation-rate buckets (so the rate limit never binds), and the
 * TWAP-based band (the sim prices at spot).
 */
import { BPS, calcBuy, MAX_SETS, MathError, priceYesBps } from "../core/fpmm.js";
import {
  evaluateAgentRisk,
  ROLE_CREATE,
  ROLE_TRADE,
  type AgentBuyRiskAction,
  type AgentCreateRiskAction,
  type AgentRiskEvaluation,
  type AgentRiskState,
} from "../core/risk.js";
import type { CapsView, Holdings } from "../core/sizing.js";
import { atomicallyOnMarket, SimContractError, type Ledger, type Outcome, type SimMarketCore, type Stateful } from "./market.js";

/** Width of one bucket of the sliding daily window (treasury `BUCKET_SECONDS`). */
export const BUCKET_SECONDS = 3_600n;
/** The trade's own hour plus the 24 before it (treasury `BUCKETS`). */
export const BUCKETS = 25;

export interface UsageWindow {
  headHour: bigint;
  amounts: bigint[];
  headIdx: number;
}

export function newWindow(): UsageWindow {
  return { headHour: 0n, amounts: Array.from({ length: BUCKETS }, () => 0n), headIdx: 0 };
}

/** treasury `advance`. */
export function advanceWindow(w: UsageWindow, nowHour: bigint): void {
  if (nowHour <= w.headHour) return;
  const diff = nowHour - w.headHour;
  const steps = Number(diff < BigInt(BUCKETS) ? diff : BigInt(BUCKETS));
  for (let i = 0; i < steps; i++) {
    w.headIdx = (w.headIdx + 1) % BUCKETS;
    w.amounts[w.headIdx] = 0n;
  }
  w.headHour = nowHour;
}

export function windowSum(w: UsageWindow): bigint {
  return w.amounts.reduce((a, b) => a + b, 0n);
}

/** treasury `consume_window`: returns the new total or throws `code`. */
export function consumeWindow(w: UsageWindow, now: bigint, amount: bigint, maxDaily: bigint, code: string): bigint {
  advanceWindow(w, now / BUCKET_SECONDS);
  const total = windowSum(w) + amount;
  if (total > maxDaily) throw new SimContractError(code);
  w.amounts[w.headIdx] = w.amounts[w.headIdx]! + amount;
  return total;
}

export interface GlobalCaps {
  maxTrade: bigint;
  maxMarket: bigint;
  maxDaily: bigint;
  /** Creation policy `max_seed` (default: unlimited). */
  maxSeed?: bigint;
}

export interface AgentCaps {
  maxTrade: bigint;
  maxDaily: bigint;
}

export const CAP_ERRORS = [
  "TradeCapExceeded",
  "MarketCapExceeded",
  "DailyCapExceeded",
  "AgentDailyCapExceeded",
  "SeedCapExceeded",
] as const;

/** Stable codes for `evaluateAgentRisk` violations (#491). */
export const RISK_ERRORS = [
  "PriceBandExceeded",
  "SlippageFloor",
  "NetExposureExceeded",
  "CreationPolicy",
  "RiskViolation",
] as const;

/** Violation message → `SimContractError` code, evaluated in this order. */
const RISK_CODE: Record<string, string> = {
  "agent is inactive or lacks ROLE_TRADE": "Unauthorized",
  "agent is inactive or lacks ROLE_CREATE": "Unauthorized",
  "trade amount must be positive": "InvalidAmount",
  "trade amount exceeds max_trade": "TradeCapExceeded",
  "spend would use queue-reserved capital": "CapitalReserved",
  "buy price is above max_buy_price_bps": "PriceBandExceeded",
  "quoted shares do not satisfy effective min_shares_out": "SlippageFloor",
  "insufficient liquid capital": "InsufficientBalance",
  "insufficient liquid capital after yield recall": "InsufficientBalance",
  "price impact exceeds max_impact_bps": "PriceBandExceeded",
  "market exposure exceeds max_market": "MarketCapExceeded",
  "global rolling 24-hour usage exceeds max_daily": "DailyCapExceeded",
  "agent rolling 24-hour usage exceeds max_daily": "AgentDailyCapExceeded",
  "net exposure exceeds max_net_exposure": "NetExposureExceeded",
  "seed amount must be positive": "InvalidAmount",
  "seed amount exceeds max_seed": "SeedCapExceeded",
  "close time is too soon": "CreationPolicy",
  "close time is too far": "CreationPolicy",
  "market category is not allowed": "CreationPolicy",
  "initial price is outside the price-policy band": "PriceBandExceeded",
  "creation rate limit exceeded": "CreationPolicy",
};

/** Price policy for `evaluateAgentRisk`; permissive, like `traderRiskCheck`. */
export interface PricePolicy {
  maxBuyPriceBps: bigint;
  minSellPriceBps: bigint;
  maxImpactBps: bigint;
  maxSlippageBps: bigint;
}

export interface TreasuryRiskOptions {
  price?: PricePolicy;
  maxNetExposure?: bigint;
}

const PERMISSIVE_PRICE: PricePolicy = {
  maxBuyPriceBps: 10_000n,
  minSellPriceBps: 0n,
  maxImpactBps: 10_000n,
  maxSlippageBps: 10_000n,
};

/** Creation policy a create is evaluated against (#491): permissive apart
 * from `max_seed`, which `agentCreateMarket` checks first anyway. */
export function defaultCreationPolicy(maxSeed: bigint): AgentCreateRiskAction["creationPolicy"] {
  return {
    maxSeed,
    maxMarketsPerWindow: 1_000_000,
    creationWindowSecs: 24n * 3_600n,
    minCloseHorizon: 0n,
    maxCloseHorizon: 10n * 365n * 24n * 3_600n,
    allowedCategories: 0x3f,
  };
}

export interface TreasuryState {
  exposure: Record<number, { amount: bigint; open: boolean }>;
  window: UsageWindow;
  agentWindows: Record<string, UsageWindow>;
}

/** Bookkeeping kept outside `state`, so a reverted call still counts. */
export interface CapStats {
  attempts: number;
  bindings: Record<string, number>;
  /** Highest global window sum / max_daily reached (0..1). */
  peakDailyUtil: number;
  /** Highest market exposure / max_market reached (0..1). */
  peakMarketUtil: number;
}

export class SimTreasury implements Stateful {
  state: TreasuryState = { exposure: {}, window: newWindow(), agentWindows: {} };
  readonly stats: CapStats = { attempts: 0, bindings: {}, peakDailyUtil: 0, peakMarketUtil: 0 };
  private readonly price: PricePolicy;
  private readonly maxNetExposure: bigint;

  constructor(
    /** Ledger account this treasury trades and holds positions as. */
    readonly account: string,
    private readonly ledger: Ledger,
    private readonly core: SimMarketCore,
    private readonly caps: GlobalCaps,
    private readonly agents: Record<string, AgentCaps>,
    riskOpts: TreasuryRiskOptions = {},
  ) {
    this.price = riskOpts.price ?? PERMISSIVE_PRICE;
    this.maxNetExposure = riskOpts.maxNetExposure ?? caps.maxMarket * 128n;
  }

  private policy(agent: string): AgentCaps {
    return this.agents[agent] ?? { maxTrade: this.caps.maxTrade, maxDaily: this.caps.maxDaily };
  }

  /** One invocation: atomic over ledger, market-core and this treasury. */
  private invoke<T>(marketId: number | undefined, fn: () => T): T {
    this.stats.attempts++;
    try {
      return atomicallyOnMarket(this.core, [this.ledger, this], marketId, fn);
    } catch (err) {
      if (err instanceof SimContractError && (CAP_ERRORS as readonly string[]).includes(err.code)) {
        this.stats.bindings[err.code] = (this.stats.bindings[err.code] ?? 0) + 1;
      }
      throw err;
    }
  }

  private checkTradeSize(agent: string, amount: bigint): void {
    if (amount <= 0n) throw new SimContractError("InvalidAmount");
    if (amount > this.policy(agent).maxTrade || amount > this.caps.maxTrade) {
      throw new SimContractError("TradeCapExceeded");
    }
  }

  /** treasury `reserve_capacity`, called after the market-core call. */
  private reserveCapacity(agent: string, marketId: number, amount: bigint, now: bigint): void {
    const exposure = this.state.exposure[marketId] ?? { amount: 0n, open: false };
    const newMarket = exposure.amount + amount;
    if (newMarket > this.caps.maxMarket) throw new SimContractError("MarketCapExceeded");
    const daily = consumeWindow(this.state.window, now, amount, this.caps.maxDaily, "DailyCapExceeded");
    const agentWindow = (this.state.agentWindows[agent] ??= newWindow());
    consumeWindow(agentWindow, now, amount, this.policy(agent).maxDaily, "AgentDailyCapExceeded");
    this.state.exposure[marketId] = { amount: newMarket, open: true };
    this.stats.peakDailyUtil = Math.max(this.stats.peakDailyUtil, ratio(daily, this.caps.maxDaily));
    this.stats.peakMarketUtil = Math.max(this.stats.peakMarketUtil, ratio(newMarket, this.caps.maxMarket));
  }

  /** The `AgentRiskState` a buy or create on `marketId` is evaluated against (#491). */
  riskState(agent: string, marketId: number | undefined, now: bigint): AgentRiskState {
    const policy = this.policy(agent);
    let netExposure = 0n;
    for (const e of Object.values(this.state.exposure)) netExposure += e.amount;
    const spent = marketId === undefined ? 0n : (this.state.exposure[marketId]?.amount ?? 0n);
    return {
      now,
      global: {
        maxTrade: this.caps.maxTrade,
        maxMarket: this.caps.maxMarket,
        maxDaily: this.caps.maxDaily,
        maxNetExposure: this.maxNetExposure,
      },
      agent: { active: true, roles: ROLE_TRADE | ROLE_CREATE, maxTrade: policy.maxTrade, maxDaily: policy.maxDaily },
      usage: { global: this.state.window, agent: this.state.agentWindows[agent] ?? newWindow() },
      idleCapital: this.ledger.balance(this.account),
      queueReservedCapital: 0n,
      netExposure,
      marketExposure: marketId === undefined ? 0n : this.marketExposure(marketId),
      marketNetPosition: { collateralIn: spent, collateralOut: 0n },
      yieldLiquidity: { enabled: false, available: 0n },
      price: this.price,
    };
  }

  /** The `CapsView` production's `chainCandidates` would read for this market (#491). */
  capsView(agent: string, marketId: number, now: bigint): CapsView {
    const policy = this.policy(agent);
    const w = structuredClone(this.state.window);
    advanceWindow(w, now / BUCKET_SECONDS);
    const dailyUsed = windowSum(w);
    const headroom = this.caps.maxDaily - dailyUsed > 0n ? this.caps.maxDaily - dailyUsed : 0n;
    const balance = this.ledger.balance(this.account);
    return {
      maxTrade: policy.maxTrade < this.caps.maxTrade ? policy.maxTrade : this.caps.maxTrade,
      maxMarket: this.caps.maxMarket,
      marketExposure: this.marketExposure(marketId),
      maxDaily: this.caps.maxDaily,
      dailyUsed,
      dailyHeadroom: headroom,
      availableCapital: balance < headroom ? balance : headroom,
    };
  }

  holdings(marketId: number): Holdings {
    const p = this.core.market(marketId).positions[this.account];
    return { yes: p?.yes ?? 0n, no: p?.no ?? 0n };
  }

  /** Throws the first violation's stable code; `unverifiable` is always empty in the sim. */
  private enforce(evaluation: AgentRiskEvaluation): void {
    for (const violation of evaluation.violations) {
      throw new SimContractError(RISK_CODE[violation] ?? "RiskViolation");
    }
  }

  /** Pre-mutation buy gate: price band / slippage floor / impact / caps / net exposure (#491). */
  private checkBuyRisk(agent: string, marketId: number, outcome: Outcome, amount: bigint, minSharesOut: bigint, now: bigint): void {
    try {
      const m = this.core.market(marketId);
      const yes = outcome === "Yes";
      const current = priceYesBps(m.reserveYes, m.reserveNo);
      const quote = calcBuy(yes ? m.reserveYes : m.reserveNo, yes ? m.reserveNo : m.reserveYes, amount, m.feeBps);
      const action: AgentBuyRiskAction = {
        kind: "buy",
        amount,
        priceBeforeBps: yes ? current : BPS - current,
        priceAfterBps: (quote.newReserveOther * BPS) / (quote.newReserveBought + quote.newReserveOther),
        quotedShares: quote.sharesOut,
        minSharesOut,
      };
      this.enforce(evaluateAgentRisk(action, this.riskState(agent, marketId, now)));
    } catch (err) {
      // core.buy maps the same MathError to its market-core code; defer to it.
      if (err instanceof MathError) return;
      throw err;
    }
  }

  /** Pre-mutation create gate: seed, horizons, category, rate, caps (#491). */
  private checkCreateRisk(agent: string, seed: bigint, initialYesBps: bigint, closeTime: bigint, now: bigint): void {
    const action: AgentCreateRiskAction = {
      kind: "create",
      seedAmount: seed,
      closeTime,
      category: "Crypto",
      initialYesBps,
      creationPolicy: defaultCreationPolicy(this.caps.maxSeed ?? MAX_SETS),
      creationBuckets: [],
    };
    this.enforce(evaluateAgentRisk(action, this.riskState(agent, undefined, now)));
  }

  agentCreateMarket(agent: string, seed: bigint, initialYesBps: bigint, closeTime: bigint, now: bigint): number {
    return this.invoke(undefined, () => {
      if (seed <= 0n) throw new SimContractError("InvalidAmount");
      if (this.caps.maxSeed !== undefined && seed > this.caps.maxSeed) throw new SimContractError("SeedCapExceeded");
      this.checkCreateRisk(agent, seed, initialYesBps, closeTime, now);
      const id = this.core.createMarket(this.account, seed, initialYesBps, closeTime, now);
      this.reserveCapacity(agent, id, seed, now);
      return id;
    });
  }

  agentBuy(agent: string, marketId: number, outcome: Outcome, collateralIn: bigint, minSharesOut: bigint, now: bigint): bigint {
    return this.invoke(marketId, () => {
      this.checkTradeSize(agent, collateralIn);
      this.checkBuyRisk(agent, marketId, outcome, collateralIn, minSharesOut, now);
      const shares = this.core.buy(this.account, marketId, outcome, collateralIn, minSharesOut, now);
      this.reserveCapacity(agent, marketId, collateralIn, now);
      return shares;
    });
  }

  /** Uncapped: selling returns capital to the treasury. */
  agentSell(agent: string, marketId: number, outcome: Outcome, collateralOut: bigint, maxSharesIn: bigint, now: bigint): bigint {
    void agent;
    return this.invoke(marketId, () => this.core.sell(this.account, marketId, outcome, collateralOut, maxSharesIn, now));
  }

  /** Current global window sum at `now` (read-only). */
  dailyUsage(now: bigint): bigint {
    const w = structuredClone(this.state.window);
    advanceWindow(w, now / BUCKET_SECONDS);
    return windowSum(w);
  }

  marketExposure(marketId: number): bigint {
    return this.state.exposure[marketId]?.amount ?? 0n;
  }
}

function ratio(a: bigint, b: bigint): number {
  return b > 0n ? Number((a * 1_000_000n) / b) / 1_000_000 : 0;
}
