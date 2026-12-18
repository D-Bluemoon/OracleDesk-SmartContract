/**
 * Cross-market arbitrage as a runtime task (#108), enabled with ARB_ENABLED.
 * Each tick (live mode) first finishes any plan a crash left open, then for
 * every relation in ARB_RELATIONS_FILE: reads both markets and the treasury's
 * positions through the bindings, validates the relation, plans, applies the
 * risk checks and executes. Dry-run plans and logs without trading.
 *
 * #368: execution goes through the treasury's bounded v2 entrypoints —
 * `agent_buy_v2` / `agent_sell_v2` with per-leg `limit_price_bps` derived
 * from the plan's profit budget (capped by the treasury's on-chain price
 * policy) and ledger-time deadlines — never through legacy `agent_buy` /
 * `agent_sell`.
 */
import { readFileSync } from "node:fs";
import type { ArbConfig } from "../../core/config.js";
import { checkArbPlan } from "../../core/risk.js";
import { BPS } from "../../core/fpmm.js";
import { capByPolicy, legLimits, type LegLimits } from "../../core/strategies/arb-limits.js";
import {
  executeArbPlan,
  FileArbJournal,
  recoverArbitrage,
  type ArbChain,
  type ArbJournal,
  type ExecutorDeps,
} from "../../core/strategies/arb-executor.js";
import { parseRelations, planArbitrage, validateRelation, type Holding, type MarketSnapshot } from "../../core/strategies/arbitrage.js";
import type { TraceStore } from "../../core/trace.js";
import type { StellarAdapter } from "../../stellar/adapter.js";
import { openingsAllowed } from "./mode.js";
import { recordPendingTrace } from "./traces.js";
import { publishChain, type TraceChainConfig } from "./trace-chain.js";
import type { Task, TaskContext } from "../runtime.js";

export type ArbAdapter = Pick<
  StellarAdapter,
  | "mode"
  | "agent"
  | "getMarket"
  | "treasuryPosition"
  | "riskCaps"
  | "marketSpent"
  | "agentBuyV2"
  | "agentSellV2"
  | "ledgerTime"
  | "publishTrace"
> &
  Partial<Pick<StellarAdapter, "treasuryMode" | "treasuryPricePolicy">>;

export interface ArbDeps {
  adapter: ArbAdapter;
  cfg: ArbConfig;
  traceStore: TraceStore;
  /** #349: chained + signed publishing; absent means legacy. */
  traceChain?: TraceChainConfig;
  nowSecs: () => number;
  journal?: ArbJournal;
  readFile?: (path: string) => string;
}

function value<T>(r: { dryRun: boolean; value?: T }, what: string): T {
  if (r.dryRun) throw new Error(`${what}: dry-run result has no value`);
  return r.value as T;
}

/**
 * The executor's chain operations, through the real adapter. The executor
 * runs inside `ctx.submit`, so `publishTrace` only queues the trace (a nested
 * submit would deadlock the FIFO mutex); the tick publishes it afterwards.
 */
export function adapterChain(adapter: ArbAdapter, ctx: TaskContext): ArbChain {
  return {
    async market(id) {
      const m = await adapter.getMarket(id);
      if (!m) throw new Error(`market ${id} not found`);
      return { id, reserveYes: m.reserveYes, reserveNo: m.reserveNo, feeBps: m.feeBps, closeTime: m.closeTime, status: m.status, resolutionHash: m.resolutionHash };
    },
    position: (id) => adapter.treasuryPosition(id),
    async ledgerTime() {
      return adapter.ledgerTime();
    },
    async buy(a) {
      // agent_buy_v2: per-share limit price and a ledger-time deadline (#368).
      const r = await adapter.agentBuyV2({
        market_id: a.marketId,
        outcome: { tag: a.outcome, values: undefined },
        collateral_in: a.collateralIn,
        min_shares_out: a.minSharesOut,
        limit_price_bps: Number(a.limitPriceBps),
        deadline: a.deadline,
      });
      return value(r, "agent_buy_v2");
    },
    async sell(a) {
      // agent_sell_v2: a non-zero limit price is the unwind's price floor (#368).
      const r = await adapter.agentSellV2({
        market_id: a.marketId,
        outcome: { tag: a.outcome, values: undefined },
        collateral_out: a.collateralOut,
        max_shares_in: a.maxSharesIn,
        limit_price_bps: Number(a.limitPriceBps),
        deadline: a.deadline,
      });
      return value(r, "agent_sell_v2");
    },
    async publishTrace(a) {
      recordPendingTrace(ctx, { agent: adapter.agent, marketId: a.marketId, action: a.action, traceHash: a.traceHash, cid: a.cid });
    },
  };
}

/** Arbitrage legs submitted but not closed, per the journal. */
function openLegs(journal: ArbJournal): number {
  const open = new Map<string, number>();
  for (const e of journal.entries()) {
    if (e.step === "leg1:intent" || e.step === "leg2:intent") open.set(e.planId, (open.get(e.planId) ?? 0) + 1);
    if (e.step === "closed") open.delete(e.planId);
  }
  return [...open.values()].reduce((a, b) => a + b, 0);
}

/** Limits for one plan, capped by the treasury's on-chain price band (#368). */
async function limitsFor(adapter: ArbAdapter, cfg: ArbConfig, plan: Parameters<typeof legLimits>[0]): Promise<LegLimits> {
  const limits = legLimits(plan, cfg.minProfit, "leg2-reserve", cfg.maxLegLoss);
  const policy = adapter.treasuryPricePolicy
    ? await adapter.treasuryPricePolicy().catch(() => undefined)
    : undefined;
  const cap = policy && policy.maxBuyBps > 0n ? policy.maxBuyBps : undefined;
  return {
    leg1Bps: capByPolicy(limits.leg1Bps, cap),
    leg2Bps: capByPolicy(limits.leg2Bps, cap),
  };
}

export async function arbitrageTick(d: ArbDeps, ctx: TaskContext): Promise<void> {
  const journal = d.journal ?? new FileArbJournal(d.cfg.journalFile);
  const live = d.adapter.mode === "live";
  const chain = adapterChain(d.adapter);
  const executor: ExecutorDeps = {
    chain: adapterChain(d.adapter, ctx),
    journal,
    traceStore: d.traceStore,
    maxLegLoss: d.cfg.maxLegLoss,
    maxUnwindRetries: d.cfg.maxUnwindRetries,
    now: d.nowSecs,
    log: (event, fields) => ctx.log.info(event, fields),
    thresholds: { minProfit: d.cfg.minProfit, minProfitBps: d.cfg.minProfitBps },
    legDeadlineSecs: d.cfg.legDeadlineSecs,
    unwindFloorBps: d.cfg.unwindFloorBps,
    unwindAcceptLoss: d.cfg.unwindAcceptLoss,
    useRouter: d.cfg.useRouter,
    // #349 hook: keep the plan/result traces in the shared pending queue.
    pendingTrace: (t) => recordPendingTrace(ctx, {
      marketId: t.marketId,
      action: t.action,
      traceHash: t.traceHash,
      cid: t.cid,
    }),
  };
  const defaultLimits: LegLimits = { leg1Bps: BPS, leg2Bps: BPS };
  if (live) {
    for (const r of await ctx.submit(() => recoverArbitrage(executor), "arb:recover")) ctx.log.info("ARB_RECOVERED", { ...r });
    await publishChain(ctx, d.adapter, d.traceChain);
  }

  // Recovery above may unwind (a reduction); planning new legs opens exposure.
  if (!(await openingsAllowed(d.adapter, ctx, "ARB"))) return;
  const graph = parseRelations((d.readFile ?? ((p) => readFileSync(p, "utf8")))(d.cfg.relationsFile!));
  const caps = await d.adapter.riskCaps();
  const dailyRemaining = caps.maxDaily > caps.dailyUsed ? caps.maxDaily - caps.dailyUsed : 0n;
  const chain = adapterChain(d.adapter, ctx);
  const usable = (caps.maxMarket * (10_000n - d.cfg.marketHeadroomBps)) / 10_000n;

  for (const rel of graph.relations) {
    if (ctx.signal.aborted) return;
    const ids = [BigInt(rel.a), BigInt(rel.b)];
    const markets = new Map<bigint, MarketSnapshot>();
    for (const id of ids) {
      const m = await chain.market(id).catch(() => undefined);
      if (m) markets.set(id, m);
    }
    const problems = validateRelation(rel, markets, d.nowSecs());
    if (problems.length > 0) {
      ctx.log.warn("ARB_RELATION_REJECTED", { relation: rel.id, problems });
      continue;
    }
    const holdings = new Map<bigint, Holding>();
    const spent = new Map<bigint, bigint>();
    for (const id of ids) {
      holdings.set(id, await d.adapter.treasuryPosition(id));
      spent.set(id, await d.adapter.marketSpent(id));
    }
    const headroom = new Map(ids.map((id) => [id, usable > spent.get(id)! ? usable - spent.get(id)! : 0n]));
    const result = planArbitrage({
      relation: rel,
      graphHash: graph.hash,
      markets,
      holdings,
      caps: { maxTrade: caps.maxTrade, marketHeadroom: headroom, dailyRemaining, maxNotional: d.cfg.maxNotional },
      thresholds: { minProfit: d.cfg.minProfit, minProfitBps: d.cfg.minProfitBps },
    });
    if (!result.plan) {
      ctx.log.info("ARB_NO_PLAN", { relation: rel.id, reason: result.reason });
      continue;
    }
    const plan = result.plan;
    const risk = checkArbPlan(
      plan,
      { maxTrade: caps.maxTrade, maxMarket: caps.maxMarket, marketSpent: spent, dailyRemaining, openLegs: openLegs(journal) },
      { maxNotional: d.cfg.maxNotional, maxUnhedged: d.cfg.maxUnhedged, marketHeadroomBps: d.cfg.marketHeadroomBps, maxOpenLegs: d.cfg.maxOpenLegs, maxUnwindRetries: d.cfg.maxUnwindRetries },
    );
    if (risk.length > 0) {
      ctx.log.warn("ARB_RISK_REJECTED", { relation: rel.id, problems: risk });
      continue;
    }
    ctx.log.info("ARB_PLAN", { relation: rel.id, shares: plan.shares, cost: plan.cost, profit: plan.profit, profitBps: plan.profitBps });
    if (!live) continue;
    const limits = await limitsFor(d.adapter, d.cfg, plan);
    const outcome = await ctx.submit(() => executeArbPlan(plan, executor, limits), `arb:${rel.id}`);
    ctx.log.info("ARB_RESULT", { ...outcome });
    if (live) await publishChain(ctx, d.adapter, d.traceChain);
  }
}

export function arbitrageTask(d: ArbDeps, opts: { intervalMs: number }): Task {
  return { name: "arbitrage", mode: d.adapter.mode, ...opts, run: (ctx) => arbitrageTick(d, ctx) };
}
