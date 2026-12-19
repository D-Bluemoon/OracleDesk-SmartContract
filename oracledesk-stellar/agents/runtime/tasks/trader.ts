/**
 * The trader as a runtime task: the body of the old bin/trader.ts main().
 *
 * For each candidate market: skip our own markets until the maker has
 * revealed them (and anything still "creating"); under that market's
 * advisory lock, decide, store the trace, quote, then submit a bounded
 * `agent_buy_v2` (intent recorded first, "done" after) and publish the
 * trace through the pending-trace queue.
 */
import { BPS } from "../../core/fpmm.js";
import { deltaBps, type Inventory } from "../../core/inventory.js";
import { decideTrade, decideTradeSized, type FairValueResult, type MarketState } from "../../core/strategy.js";
import type { CapsView, Holdings, SizingParams } from "../../core/sizing.js";
import { buildTrace, buildTraceV2, decisionHashBuy, type FairValueEstimate, type TraceStore } from "../../core/trace.js";
import {
  isDueDiligenceApproved,
  rejectChangedState,
  unavailableDueDiligence,
  type DueDiligenceVerdict,
} from "../../core/due-diligence.js";
import type { StellarAdapter } from "../../stellar/adapter.js";
import type { Task, TaskContext } from "../runtime.js";
import { openingsAllowed } from "./mode.js";
import { recordPendingTrace, traceKey } from "./traces.js";
import { publishChain, type TraceChainConfig } from "./trace-chain.js";
import type { ExitParams, ExitSizingParams } from "../../core/exit.js";
import { exitPass, inExitCooldown, recordBuyFill } from "./trader-exit.js";

export interface TraderRiskInput {
  marketId: bigint;
  amount: bigint;
  priceBeforeBps: bigint;
  priceAfterBps: bigint;
  quotedShares: bigint;
  minSharesOut: bigint;
}

export interface TraderRiskCheck {
  (input: TraderRiskInput): Promise<{ violations: string[]; unverifiable: string[] }>;
}

export interface TraderCandidate {
  market: MarketState;
  fairValueBps: number;
  /** Estimate-specific uncertainty (#331); overrides `TraderDeps.uncertaintyBps`. */
  uncertaintyBps?: number;
  /** The full estimate, recorded in the buy trace for replay (#331). */
  fairValue?: FairValueResult;
  /** Close time of the ledger the market state was read at (unix secs). */
  ledgerCloseTime?: number;
  /** Creator address, when known (our treasury => one of our own markets). */
  creator?: string;
  questionHash?: string;
  /** Ledger the market state was read at, if known. */
  ledger?: number;
  holdings?: Holdings;
  caps?: CapsView;
  setsMinted?: bigint;
  inventory?: Inventory;
  /** Market-core TWAP of the YES price (bps), used for an approximate cost basis (#342). */
  twapYesBps?: number;
}

/** #342 exit policy wiring; absent (the default) means hold to resolution. */
export interface TraderExitDeps {
  /** Every market the treasury holds a position in, near-close ones included. */
  heldCandidates: () => Promise<TraderCandidate[]>;
  params: ExitParams;
  sizing: ExitSizingParams;
  /** Backoff after a treasury policy rejection, seconds. */
  backoffSecs?: number;
}

export interface TraderDeps {
  adapter: Pick<StellarAdapter, "mode" | "agent" | "quoteBuy" | "agentBuyV2" | "publishTrace" | "publishDecisionTrace" | "agentBuyTraced">
    & Partial<Pick<StellarAdapter, "riskCaps" | "marketExposure" | "treasuryPosition" | "treasuryMode">>
    & Partial<Pick<StellarAdapter, "agentSellV2" | "quoteSell" | "pricePolicy" | "openMarkets">>;
  traceStore: TraceStore;
  /** #349: chained + signed publishing; absent means legacy. */
  traceChain?: TraceChainConfig;
  candidates: () => Promise<TraderCandidate[]>;
  /** This deployment's treasury contract id (creator of our own markets). */
  treasury?: string;
  /** Contract ids recorded in v2 trade traces. */
  contracts?: { marketCore: string; treasury: string };
  minEdgeBps: number;
  tradeSizeStroops: bigint;
  slippageBps: bigint;
  sizingParams?: SizingParams;
  uncertaintyBps?: bigint;
  inventoryMaxDeltaBps?: bigint;
  deadlineSecs: number;
  /** Unix seconds. */
  nowSecs: () => number;
  /**
   * Must re-read and verify current on-chain state, metadata, commitments,
   * resolution viability, and applicable trust policy. Missing verifier
   * configuration rejects trades.
   */
  dueDiligence?: (marketId: bigint) => Promise<DueDiligenceVerdict>;
  riskCheck?: TraderRiskCheck;
  exit?: TraderExitDeps;
}

export const TRADES = "trader.trades";
export const EVALUATED = "trader.markets";

async function verifyTrade(deps: TraderDeps, marketId: bigint, nowSecs: () => number): Promise<DueDiligenceVerdict> {
  return deps.dueDiligence
    ? deps.dueDiligence(marketId)
    : unavailableDueDiligence(marketId, nowSecs() * 1000);
}

/** The pre-chain-state demo pair (YES at 40% vs fair 60%). */
export async function fixtureCandidates(nowSecs: number): Promise<TraderCandidate[]> {
  return [{ market: { marketId: 0, question: "demo", yesBps: 4000, closeTime: nowSecs + 3600 }, fairValueBps: 6000 }];
}

const REBALANCE = "trader.rebalance";

/**
 * #366: throttle the keeper call to `rebalanceIntervalMs` and only submit it
 * when the chain needs it — `QueueReserved > 0`, or idle capital below about
 * a fifth of the vault while some capital sits in Blend. Errors are logged
 * and swallowed: the keeper is permissionless and retried on the next due
 * tick, and a drawdown pause still permits the sells and recalls it performs.
 */
async function maybeRebalanceYield(deps: TraderDeps, ctx: TaskContext): Promise<void> {
  const interval = deps.rebalanceIntervalMs ?? 0;
  const adapter = deps.adapter;
  if (interval <= 0 || !adapter.rebalanceYield || !adapter.treasuryCapital) return;
  const last = ctx.state.get<number>(REBALANCE, "last") ?? 0;
  if (ctx.now() - last < interval) return;
  ctx.state.set(REBALANCE, "last", ctx.now());
  try {
    const capital = await adapter.treasuryCapital();
    const nav = capital.liquid + capital.yieldPrincipal;
    const lowIdle = capital.yieldPrincipal > 0n && capital.liquid * 5n < nav;
    if (capital.queueReserved <= 0n && !lowIdle) return;
    const result = await ctx.submit(() => adapter.rebalanceYield!(8), "treasury:rebalance_yield");
    ctx.log.info("TRADER_REBALANCE", { outcome: result.dryRun ? "dry-run" : "submitted" });
  } catch (err) {
    ctx.log.warn("TRADER_REBALANCE_FAILED", { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function traderTick(deps: TraderDeps, ctx: TaskContext): Promise<void> {
  const live = deps.adapter.mode === "live";
  if (live) await publishChain(ctx, deps.adapter, deps.traceChain);
  // Exits first (#342), and before the openings gate: a drawdown-paused
  // treasury still accepts sells, so de-risking must not wait for Normal.
  const exited = deps.exit
    ? await exitPass(
        {
          adapter: deps.adapter,
          traceStore: deps.traceStore,
          heldCandidates: deps.exit.heldCandidates,
          params: deps.exit.params,
          sizing: deps.exit.sizing,
          kelly: deps.sizingParams,
          uncertaintyBps: deps.uncertaintyBps,
          backoffSecs: deps.exit.backoffSecs,
          nowSecs: deps.nowSecs,
          traceChain: deps.traceChain,
        },
        ctx,
      )
    : new Set<number>();
  // The trader only opens exposure: skip the whole tick unless the treasury is Normal.
  if (!(await openingsAllowed(deps.adapter, ctx, "TRADER"))) return;
  const candidates = await deps.candidates();
  if (candidates.length === 0) ctx.log.info("TRADER_NO_MARKETS");
  for (const c of candidates) {
    if (ctx.signal.aborted) return;
    const { market, fairValueBps } = c;
    if (exited.has(market.marketId) ||
        (deps.exit && inExitCooldown(ctx, market.marketId, deps.nowSecs(), deps.exit.params.cooldownSecs))) {
      // Anti-churn: never buy back into a market we just reduced.
      ctx.log.info("TRADER_SKIP_RECENT_EXIT", { market: market.marketId });
      continue;
    }
    const directional = c.inventory && ((c.inventory.delta > 0n && fairValueBps > market.yesBps) ||
      (c.inventory.delta < 0n && fairValueBps < market.yesBps));
    if (c.inventory && directional && deps.inventoryMaxDeltaBps !== undefined &&
        deltaBps(c.inventory, c.inventory.floor > 0n ? c.inventory.floor : 1n) > deps.inventoryMaxDeltaBps) {
      ctx.log.info("TRADER_SKIP_INVENTORY_BAND", { market: market.marketId, delta: c.inventory.delta });
      continue;
    }
    const own = deps.treasury !== undefined && c.creator === deps.treasury;
    if (own && !ctx.locks.ownMarketTradable(market.marketId, c.questionHash)) {
      ctx.log.info("TRADER_SKIP_UNREVEALED", { market: market.marketId, status: ctx.locks.status(market.marketId) ?? "unknown" });
      continue;
    }
    await ctx.locks.withLock(market.marketId, async () => {
      ctx.state.set(EVALUATED, String(market.marketId), { at: ctx.now(), ledger: c.ledger, yesBps: market.yesBps });
      const pool = market.reserveYesStroops !== undefined && market.reserveNoStroops !== undefined && market.feeBps !== undefined
        ? {
            reserveYes: market.reserveYesStroops,
            reserveNo: market.reserveNoStroops,
            feeBps: BigInt(market.feeBps),
            setsMinted: c.setsMinted ?? 0n,
          }
        : undefined;
      const sized = pool && c.holdings && c.caps && deps.sizingParams
        ? decideTradeSized(
            market,
            pool,
            c.holdings,
            c.caps,
            {
              fairYesBps: BigInt(fairValueBps),
              uncertaintyBps: c.uncertaintyBps !== undefined ? BigInt(c.uncertaintyBps) : (deps.uncertaintyBps ?? 0n),
            },
            deps.sizingParams,
            deps.minEdgeBps,
          )
        : undefined;
      const decision = sized ?? decideTrade(market, fairValueBps, {
        minEdgeBps: deps.minEdgeBps,
        tradeSizeStroops: deps.tradeSizeStroops,
      });
      ctx.log.info("TRADER_DECISION", { market: market.marketId, action: decision.action, reasoning: decision.reasoning });
      if (decision.action === "skip") return;

      const outcome = { tag: decision.outcome!, values: undefined as void };
      const collateralIn = decision.collateralInStroops!;
      const quoted = await deps.adapter.quoteBuy({ market_id: BigInt(market.marketId), outcome, collateral_in: collateralIn });
      const minSharesOut = sized?.sizedBuy?.minSharesOut
        ?? (quoted * (BPS - deps.slippageBps)) / BPS;
      const limitPriceBps = sized?.sizing
        ? Number(sized.sizing.inputs.targetBps)
        : decision.outcome === "Yes" ? fairValueBps : Number(BPS) - fairValueBps;
      const deadline = BigInt(deps.nowSecs() + deps.deadlineSecs);
      ctx.log.info("TRADER_QUOTE", { quoted, minSharesOut, limitPriceBps, deadline });
      if (deps.riskCheck && live) {
        const risk = await deps.riskCheck({
          marketId: BigInt(market.marketId),
          amount: collateralIn,
          priceBeforeBps: BigInt(limitPriceBps),
          priceAfterBps: BigInt(limitPriceBps),
          quotedShares: quoted,
          minSharesOut,
        });
        if (risk.unverifiable.length > 0) ctx.log.warn("TRADER_RISK_UNVERIFIABLE", { market: market.marketId, reasons: risk.unverifiable });
        if (risk.violations.length > 0) {
          ctx.log.error("TRADER_RISK_VIOLATION", { market: market.marketId, reasons: risk.violations });
          await ctx.kill({ code: "risk", detail: risk.violations.join("; "), at: ctx.now() });
          return;
        }
      }
      if (ctx.signal.aborted) return;

      const verdict = await verifyTrade(deps, BigInt(market.marketId), deps.nowSecs);
      const approved = isDueDiligenceApproved(verdict, String(market.marketId), ctx.now());
      ctx.log.info("TRADER_DUE_DILIGENCE", { market: market.marketId, verdict });
      const v2 = approved
        ? buyTraceV2(deps, c, {
            reasoning: decision.reasoning,
            outcome: decision.outcome!,
            collateralIn,
            minSharesOut,
            extensions: { decision, sizing: sized?.sizing, dueDiligence: verdict, limitPriceBps },
          })
        : undefined;
      const built = v2 ?? buildTrace({
        agent: "trader",
        marketId: market.marketId,
        action: approved ? "buy" : "skip",
        reasoning: approved
          ? decision.reasoning
          : `trade rejected by due diligence: ${verdict.reasons.map((reason) => reason.code).join(", ")}`,
        inputs: { market, fairValueBps, ...(c.fairValue ? { fairValue: c.fairValue } : {}), decision, sizing: sized?.sizing, dueDiligence: verdict },
      });
      const { cid } = await deps.traceStore.put(built.hash, built.json);
      ctx.log.info("TRADER_TRACE", { trace: built.hash, cid });

      if (!approved) {
        if (live) {
          recordPendingTrace(ctx, {
            agent: deps.adapter.agent,
            marketId: BigInt(market.marketId),
            action: "skip",
            traceHash: built.hash,
            cid,
          });
          await publishChain(ctx, deps.adapter, deps.traceChain);
        }
        return;
      }

      const key = `${market.marketId}:${built.hash}`;
      if (live) ctx.state.set(TRADES, key, { status: "intent", at: ctx.now() });
      const outcomeTag = decision.outcome === "Yes" ? 0 : 1;
      const decisionHash = decisionHashBuy({
        marketId: BigInt(market.marketId),
        outcome: decision.outcome!,
        collateralIn,
        minSharesOut,
        limitPriceBps,
        deadline,
      });
      let traceId: bigint | undefined;
      if (live) {
        recordPendingTrace(ctx, {
            agent: deps.adapter.agent,
          marketId: BigInt(market.marketId),
          action: "buy",
          traceHash: built.hash,
          cid,
          decisionHash,
        });
        // #482: publish just this decision trace — an unrelated stuck trace
        // must not stop the trade, but trace-before-trade stays strict for
        // the trade at hand.
        const ownKey = traceKey({ marketId: BigInt(market.marketId), action: "buy", traceHash: built.hash });
        await publishChain(ctx, deps.adapter, deps.traceChain, { only: ownKey });
        traceId = ctx.state.get<{ traceId?: bigint }>("traces", ownKey)?.traceId;
        if (traceId === undefined) throw new Error("trace was not published before trade");
      }
      const submission = await ctx.submit(async () => {
        const observedVerdict = await verifyTrade(deps, BigInt(market.marketId), deps.nowSecs);
        const finalVerdict = observedVerdict.stateFingerprint === verdict.stateFingerprint
          ? observedVerdict
          : rejectChangedState(observedVerdict);
        if (!isDueDiligenceApproved(finalVerdict, String(market.marketId), ctx.now())) {
          return { kind: "rejected" as const, verdict: finalVerdict };
        }
        const args = {
          market_id: BigInt(market.marketId),
          outcome,
          collateral_in: collateralIn,
          min_shares_out: minSharesOut,
          limit_price_bps: limitPriceBps,
          deadline,
        };
        return {
          kind: "submitted" as const,
          result: live && traceId !== undefined
            ? await deps.adapter.agentBuyTraced({
                agent: deps.adapter.agent,
                marketId: args.market_id,
                outcome: outcomeTag,
                collateralIn: args.collateral_in,
                minSharesOut: args.min_shares_out,
                limitPriceBps: args.limit_price_bps,
                deadline: args.deadline,
                traceId,
              })
            : await deps.adapter.agentBuyV2(args),
        };
      }, `buy:${key}`, { priority: "trade", deadlineMs: Number(deadline) * 1000 });
      if (submission.kind === "rejected") {
        const rejectedTrace = buildTrace({
          agent: "trader",
          marketId: market.marketId,
          action: "skip",
          reasoning: `trade rejected by final due-diligence recheck: ${submission.verdict.reasons.map((reason) => reason.code).join(", ")}`,
          inputs: { market, fairValueBps, decision, dueDiligence: submission.verdict },
        });
        const rejectedTraceStore = await deps.traceStore.put(rejectedTrace.hash, rejectedTrace.json);
        ctx.log.warn("TRADER_DUE_DILIGENCE_REJECTED", { market: market.marketId, verdict: submission.verdict });
        if (live) {
          recordPendingTrace(ctx, {
            agent: deps.adapter.agent,
            marketId: BigInt(market.marketId),
            action: "skip",
            traceHash: rejectedTrace.hash,
            cid: rejectedTraceStore.cid,
          });
          await publishChain(ctx, deps.adapter, deps.traceChain);
        }
        return;
      }
      const result = submission.result;
      ctx.log.info("TRADER_BUY", { result });
      if (result.dryRun) return;
      ctx.state.set(TRADES, key, { status: "done", shares: result.value, traceId, at: ctx.now() });
      if (deps.exit && typeof result.value === "bigint") {
        recordBuyFill(ctx, market.marketId, decision.outcome!, result.value, collateralIn);
      }
    });
  }
}

export function traderTask(deps: TraderDeps, opts: { intervalMs: number; jitterMs?: number }): Task {
  return { name: "trader", mode: deps.adapter.mode, ...opts, run: (ctx) => traderTick(deps, ctx) };
}

/**
 * A schema-v2 buy trace (#331) when the candidate carries everything v2
 * needs (pool reserves, fee, ledger, contracts); otherwise undefined and the
 * caller keeps the v1 shape. The fair value, including the estimator's full
 * `model`, is recorded so the trace replays to the same bps.
 */
export function buyTraceV2(
  deps: TraderDeps,
  c: TraderCandidate,
  order: {
    reasoning: string;
    outcome: "Yes" | "No";
    collateralIn: bigint;
    minSharesOut: bigint;
    extensions: Record<string, unknown>;
  },
) {
  const m = c.market;
  if (
    m.reserveYesStroops === undefined ||
    m.reserveNoStroops === undefined ||
    m.feeBps === undefined ||
    c.ledger === undefined ||
    c.ledgerCloseTime === undefined ||
    !deps.contracts
  )
    return undefined;
  const total = m.reserveYesStroops + m.reserveNoStroops;
  const fairValue: FairValueEstimate = c.fairValue
    ? {
        bps: c.fairValue.fairYesBps,
        source: c.fairValue.source,
        observedAt: c.fairValue.observedAt,
        ...(c.fairValue.model ? { model: c.fairValue.model } : {}),
      }
    : { bps: c.fairValueBps, source: "static", observedAt: c.ledgerCloseTime };
  return buildTraceV2({
    agent: "trader",
    marketId: String(m.marketId),
    action: "buy",
    reasoning: order.reasoning,
    inputs: {
      marketId: String(m.marketId),
      ledgerSequence: c.ledger,
      ledgerCloseTime: c.ledgerCloseTime,
      reserveYes: m.reserveYesStroops.toString(),
      reserveNo: m.reserveNoStroops.toString(),
      feeBps: m.feeBps,
      priceYesBps: total > 0n ? Number((m.reserveNoStroops * 10_000n) / total) : 0,
      fairValue,
      order: {
        outcome: order.outcome === "Yes" ? "yes" : "no",
        collateralIn: order.collateralIn.toString(),
        minSharesOut: order.minSharesOut.toString(),
      },
      contracts: deps.contracts,
      extensions: order.extensions,
    },
  });
}
