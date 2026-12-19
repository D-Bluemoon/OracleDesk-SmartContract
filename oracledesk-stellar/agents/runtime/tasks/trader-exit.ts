/**
 * The trader's exit pass (#342): for every market the treasury holds a
 * position in, evaluate `core/exit.ts`'s policy and, when it says so, sell
 * with `agent_sell_v2` (bounded by `max_shares_in`, a per-share limit and a
 * deadline) after storing and queueing a `sell` trace.
 *
 * It runs before entries and before the "openings allowed" gate: a
 * drawdown-paused treasury still accepts sells, so de-risking must keep
 * working when buys would revert. Treasury policy rejections
 * (`PriceOutOfBand`, `PriceImpactExceeded`, `SlippageExceeded`, `Paused`)
 * become a `hold` with backoff, never a task failure.
 *
 * Cost basis lives in `ctx.state` under `trader.positions`: updated on every
 * confirmed buy and sell, initialised on first sight from the treasury's
 * on-chain position at the market's (TWAP if known, else spot) price and
 * flagged `approx`.
 */
import { BPS } from "../../core/fpmm.js";
import {
  evaluateExit,
  isSoftExitError,
  outcomePriceBps,
  sizeExit,
  type ExitDecision,
  type ExitParams,
  type ExitSizingParams,
  type Outcome,
} from "../../core/exit.js";
import type { PoolView, SizingParams } from "../../core/sizing.js";
import { buildTrace, type TraceStore } from "../../core/trace.js";
import type { StellarAdapter } from "../../stellar/adapter.js";
import type { TaskContext } from "../runtime.js";
import { recordPendingTrace } from "./traces.js";
import { publishChain, type TraceChainConfig } from "./trace-chain.js";
import type { TraderCandidate } from "./trader.js";

export const POSITIONS = "trader.positions";
export const EXIT_TRADES = "trader.trades";

export interface SideBasis {
  shares: bigint;
  /** Collateral spent on the shares still held, stroops. */
  cost: bigint;
}

export interface PositionRecord {
  yes: SideBasis;
  no: SideBasis;
  /** True when the basis was estimated from a price, not recorded fills. */
  approx?: boolean;
  lastExitAt?: number;
  /** Unix secs before which a soft-rejected exit is not retried. */
  backoffUntil?: number;
}

export interface ExitDeps {
  adapter: Pick<StellarAdapter, "mode" | "agent" | "publishTrace">
    & Partial<Pick<StellarAdapter, "agentSellV2" | "pricePolicy" | "publishDecisionTrace">>;
  traceStore: TraceStore;
  /** Held positions, near-close markets included. */
  heldCandidates: () => Promise<TraderCandidate[]>;
  params: ExitParams;
  sizing: ExitSizingParams;
  kelly?: SizingParams;
  uncertaintyBps?: bigint;
  /** Backoff after a soft treasury rejection. */
  backoffSecs?: number;
  nowSecs: () => number;
  /** #349: chained + signed publishing; absent means legacy. */
  traceChain?: TraceChainConfig;
}

const ZERO: SideBasis = { shares: 0n, cost: 0n };

export function loadPosition(ctx: TaskContext, marketId: number | bigint): PositionRecord | undefined {
  return ctx.state.get<PositionRecord>(POSITIONS, String(marketId));
}

/** Record a confirmed buy fill. */
export function recordBuyFill(ctx: TaskContext, marketId: number | bigint, outcome: Outcome, shares: bigint, cost: bigint): void {
  const p = loadPosition(ctx, marketId) ?? { yes: ZERO, no: ZERO };
  const side = outcome === "Yes" ? "yes" : "no";
  const next: PositionRecord = { ...p, [side]: { shares: p[side].shares + shares, cost: p[side].cost + cost } };
  ctx.state.set<PositionRecord>(POSITIONS, String(marketId), next);
}

/** Record a confirmed sell: the basis shrinks pro rata with the shares sold. */
export function recordSellFill(
  ctx: TaskContext,
  marketId: number | bigint,
  outcome: Outcome,
  sharesSold: bigint,
  at: number,
): void {
  const p = loadPosition(ctx, marketId) ?? { yes: ZERO, no: ZERO };
  const side = outcome === "Yes" ? "yes" : "no";
  const cur = p[side];
  const sold = sharesSold < cur.shares ? sharesSold : cur.shares;
  const cost = cur.shares > 0n ? cur.cost - (cur.cost * sold) / cur.shares : 0n;
  ctx.state.set<PositionRecord>(POSITIONS, String(marketId), {
    ...p,
    [side]: { shares: cur.shares - sold, cost },
    lastExitAt: at,
  });
}

/** True while a market is inside its post-exit cool-down (no re-entry). */
export function inExitCooldown(ctx: TaskContext, marketId: number | bigint, now: number, cooldownSecs: bigint): boolean {
  const last = loadPosition(ctx, marketId)?.lastExitAt;
  return last !== undefined && BigInt(now - last) < cooldownSecs;
}

function poolOf(c: TraderCandidate): PoolView | undefined {
  const m = c.market;
  if (m.reserveYesStroops === undefined || m.reserveNoStroops === undefined || m.feeBps === undefined) return undefined;
  return { reserveYes: m.reserveYesStroops, reserveNo: m.reserveNoStroops, feeBps: BigInt(m.feeBps), setsMinted: c.setsMinted ?? 0n };
}

/**
 * Reconcile the stored basis with the on-chain holding: a fresh market gets
 * an approximate basis at `markBps`; shares that disappeared (redeemed,
 * unwound by an operator) shrink the basis pro rata.
 */
function reconcile(ctx: TaskContext, c: TraderCandidate, pool: PoolView): PositionRecord {
  const id = String(c.market.marketId);
  const onChain = c.holdings ?? { yes: 0n, no: 0n };
  const stored = ctx.state.get<PositionRecord>(POSITIONS, id);
  const markYes = BigInt(c.twapYesBps ?? Number(outcomePriceBps(pool, "Yes")));
  const side = (s: SideBasis | undefined, held: bigint, markBps: bigint): [SideBasis, boolean] => {
    if (!s || (s.shares === 0n && held > 0n)) return [{ shares: held, cost: (held * markBps) / BPS }, held > 0n];
    if (s.shares > held) return [{ shares: held, cost: s.shares > 0n ? (s.cost * held) / s.shares : 0n }, false];
    if (s.shares < held) return [{ shares: held, cost: s.cost + ((held - s.shares) * markBps) / BPS }, true];
    return [s, false];
  };
  const [yes, ay] = side(stored?.yes, onChain.yes, markYes);
  const [no, an] = side(stored?.no, onChain.no, BPS - markYes);
  const rec: PositionRecord = { ...stored, yes, no, approx: Boolean(stored?.approx) || ay || an };
  ctx.state.set<PositionRecord>(POSITIONS, id, rec);
  return rec;
}

/**
 * Evaluate and execute exits. Returns the market ids that exited this tick,
 * so the entry pass never buys straight back into them.
 */
export async function exitPass(deps: ExitDeps, ctx: TaskContext): Promise<Set<number>> {
  const exited = new Set<number>();
  if (!deps.adapter.agentSellV2 || !deps.adapter.pricePolicy) {
    ctx.log.warn("TRADER_EXIT_UNAVAILABLE", { reason: "adapter lacks agentSellV2/pricePolicy" });
    return exited;
  }
  const live = deps.adapter.mode === "live";
  const held = await deps.heldCandidates();
  if (held.length === 0) return exited;
  const policy = await deps.adapter.pricePolicy();
  for (const c of held) {
    if (ctx.signal.aborted) break;
    const pool = poolOf(c);
    if (!pool) continue;
    const marketId = c.market.marketId;
    await ctx.locks.withLock(marketId, async () => {
      const now = deps.nowSecs();
      const rec = reconcile(ctx, c, pool);
      if (rec.backoffUntil !== undefined && now < rec.backoffUntil) {
        ctx.log.info("TRADER_EXIT_BACKOFF", { market: marketId, until: rec.backoffUntil });
        return;
      }
      for (const outcome of ["Yes", "No"] as const) {
        const basis = outcome === "Yes" ? rec.yes : rec.no;
        if (basis.shares <= 0n) continue;
        const decision: ExitDecision = evaluateExit(
          {
            outcome,
            shares: basis.shares,
            costBasis: basis.cost,
            pool,
            fairBps: BigInt(c.fairValueBps),
            uncertaintyBps: c.uncertaintyBps !== undefined ? BigInt(c.uncertaintyBps) : (deps.uncertaintyBps ?? 0n),
            closeTime: BigInt(c.market.closeTime),
            now: BigInt(now),
            lastExitAt: rec.lastExitAt !== undefined ? BigInt(rec.lastExitAt) : undefined,
            sizing: deps.kelly,
          },
          deps.params,
        );
        ctx.log.info("TRADER_EXIT_DECISION", { market: marketId, outcome, decision, approxBasis: rec.approx === true });
        if (decision.kind === "hold") continue;
        const sizing = sizeExit(
          pool,
          outcome,
          decision.sharesToSell,
          basis.shares,
          BigInt(c.fairValueBps),
          policy,
          deps.sizing,
          BigInt(now),
        );
        if (sizing.kind === "hold") {
          ctx.log.info("TRADER_EXIT_HOLD", { market: marketId, outcome, reason: sizing.reason });
          continue;
        }
        const s = sizing.sized;
        const built = buildTrace({
          agent: "trader",
          marketId,
          action: "sell",
          reasoning: `exit ${decision.reason}: sell ${s.sharesIn} ${outcome} shares for ${s.collateralOut} stroops` +
            (s.clamped ? " (clamped by the treasury impact limit)" : ""),
          inputs: {
            position: { outcome, shares: basis.shares, costBasis: basis.cost, approx: rec.approx === true },
            decision,
            sizing: s,
            policy,
          },
        });
        const { cid } = await deps.traceStore.put(built.hash, built.json);
        const key = `sell:${marketId}:${built.hash}`;
        if (live) {
          ctx.state.set(EXIT_TRADES, key, { status: "intent", at: ctx.now() });
          recordPendingTrace(ctx, { marketId: BigInt(marketId), action: "sell", traceHash: built.hash, cid });
          await publishChain(ctx, deps.adapter, deps.traceChain);
        }
        let result;
        try {
          result = await ctx.submit(
            () =>
              deps.adapter.agentSellV2!({
                market_id: BigInt(marketId),
                outcome: { tag: outcome, values: undefined as void },
                collateral_out: s.collateralOut,
                max_shares_in: s.maxSharesIn,
                limit_price_bps: Number(s.limitPriceBps),
                deadline: s.deadline,
              }),
            key,
            { priority: "trade", deadlineMs: Number(s.deadline) * 1000 },
          );
        } catch (error) {
          if (!isSoftExitError(error)) throw error;
          const until = now + (deps.backoffSecs ?? 60);
          ctx.state.set<PositionRecord>(POSITIONS, String(marketId), { ...reconcile(ctx, c, pool), backoffUntil: until });
          ctx.log.warn("TRADER_EXIT_REJECTED", { market: marketId, outcome, error: String(error), backoffUntil: until });
          if (live) ctx.state.set(EXIT_TRADES, key, { status: "rejected", at: ctx.now() });
          return;
        }
        ctx.log.info("TRADER_SELL", { market: marketId, outcome, result });
        exited.add(marketId);
        if (result.dryRun) return;
        const sold = typeof result.value === "bigint" ? result.value : s.sharesIn;
        recordSellFill(ctx, marketId, outcome, sold, now);
        ctx.state.set(EXIT_TRADES, key, { status: "done", shares: sold, at: ctx.now() });
        return; // one exit per market per tick
      }
    });
  }
  return exited;
}
