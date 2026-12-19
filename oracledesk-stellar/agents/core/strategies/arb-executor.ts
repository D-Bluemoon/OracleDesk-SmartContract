/**
 * Sequential execution of an arbitrage plan through the treasury's bounded
 * entrypoints (#108, #368). The legs are separate transactions, so the
 * executor is a journaled state machine:
 *
 *   planned -> trace:published -> leg1:intent -> leg1:done -> leg2:intent -> leg2:done -> closed
 *          \                        \-> leg1:failed / leg1:expired                    \-> unwind:intent -> unwind:done -> closed
 *                                   \-> leg2:resized -> leg2:expired / leg2:failed    \-> unwind:deferred (next tick retries)
 *
 * Every leg and unwind is submitted through `agent_buy_v2` / `agent_sell_v2`
 * (`chain.buy` / `chain.sell` with `limitPriceBps` and a ledger-time
 * `deadline`), never through the legacy unbounded entrypoints. The limits
 * come from the plan's own profit budget (`arb-limits.ts`), capped by the
 * treasury's on-chain price policy; the deadline is recomputed from
 * `chain.ledgerTime()` at submission time, never from the planning snapshot.
 *
 * 1. The plan trace is published *before* leg one (trace-before-action), so
 *    the reasoning exists on-chain ahead of the trade it justifies. A result
 *    trace closes the plan afterwards (action `sell` for unwinds).
 * 2. Leg one, the less liquid market, is re-quoted against fresh reserves and
 *    bought with `min_shares_out` at the plan's share count and its derived
 *    limit price.
 * 3. Leg two is re-sized from leg one's *actual* fill: over- or under-fills
 *    change the hedge's share count, its cost is recomputed exactly, and the
 *    re-sized plan must still clear the configured minimum profit or leg one
 *    is unwound instead.
 * 4. The unwind is price-bounded: it never sells below `unwindFloorBps` of
 *    leg one's average cost unless an explicit `ARB_UNWIND_ACCEPT_LOSS`
 *    budget relaxes the floor stepwise across retries. When even a partial
 *    unwind cannot meet the floor, the executor defers (`unwind:deferred`)
 *    for the next tick instead of dumping into a thin pool.
 *
 * Every step is journaled before and after its submission
 * (`ARB_JOURNAL_FILE`), so `recoverArbitrage` can finish, resize or unwind a
 * plan a crash interrupted, reading the treasury's positions to settle any
 * ambiguous submission. Deadline and limit rejections are definitive
 * non-fills (market-core checks them before any state change), so they are
 * journaled as `leg*:expired` without position reconciliation.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { BPS, buyWithinLimit, calcSell, collateralForShares, MathError, sellWithinLimit } from "../fpmm.js";
import { buildTrace, type TraceStore } from "../trace.js";
import { unwindFloorProceeds, unwindLimitBps, type LegLimits } from "./arb-limits.js";
import type { ArbLeg, ArbPlan, MarketSnapshot, Side } from "./arbitrage.js";

export const ARB_JOURNAL_SCHEMA_VERSION = 2;

export type ArbStep =
  | "planned"
  | "leg1:intent"
  | "leg1:done"
  | "leg1:failed"
  | "leg1:expired"
  | "leg2:intent"
  | "leg2:done"
  | "leg2:failed"
  | "leg2:expired"
  | "leg2:resized"
  | "unwind:intent"
  | "unwind:done"
  | "unwind:failed"
  | "unwind:deferred"
  | "router:done"
  | "router:failed"
  | "trace:published"
  | "closed";

export type ArbStatus = "completed" | "unwound" | "aborted" | "unwind-failed" | "unwind-deferred";

export interface JournalEntry {
  planId: string;
  step: ArbStep;
  at: number;
  /** Journal schema version (#368); unknown steps are rejected loudly. */
  v?: number;
  data?: Record<string, unknown>;
}

export interface ArbJournal {
  append(e: JournalEntry): void;
  entries(): JournalEntry[];
}

const encode = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? { $bigint: x.toString() } : x));
const decode = (s: string) => JSON.parse(s, (_k, x) => (x && typeof x === "object" && "$bigint" in x ? BigInt(x.$bigint) : x));

/** Append-only JSON Lines journal; bigints round-trip exactly. */
export class FileArbJournal implements ArbJournal {
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }
  append(e: JournalEntry): void {
    appendFileSync(this.path, encode({ v: ARB_JOURNAL_SCHEMA_VERSION, ...e }) + "\n");
  }
  entries(): JournalEntry[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => decode(l) as JournalEntry);
  }
}

export class MemoryArbJournal implements ArbJournal {
  readonly log: JournalEntry[] = [];
  append(e: JournalEntry): void {
    this.log.push(structuredClone({ v: ARB_JOURNAL_SCHEMA_VERSION, ...e }));
  }
  entries(): JournalEntry[] {
    return structuredClone(this.log);
  }
}

/** The steps recovery understands; anything else fails loudly (#368). */
const KNOWN_STEPS = new Set<string>([
  "planned", "leg1:intent", "leg1:done", "leg1:failed", "leg1:expired",
  "leg2:intent", "leg2:done", "leg2:failed", "leg2:expired", "leg2:resized",
  "unwind:intent", "unwind:done", "unwind:failed", "unwind:deferred",
  "router:done", "router:failed", "trace:published", "closed",
]);

/** The chain operations the executor needs; the adapter supplies them in production. */
export interface ArbChain {
  market(id: bigint): Promise<MarketSnapshot>;
  /** The treasury's shares of each side in a market. */
  position(id: bigint): Promise<{ yes: bigint; no: bigint }>;
  /** Ledger time in seconds, read at submission time (#368). */
  ledgerTime(): Promise<bigint>;
  /** agent_buy_v2; resolves to the shares received. */
  buy(a: { marketId: bigint; outcome: Side; collateralIn: bigint; minSharesOut: bigint; limitPriceBps: bigint; deadline: bigint }): Promise<bigint>;
  /** agent_sell_v2; resolves to the shares sold. */
  sell(a: { marketId: bigint; outcome: Side; collateralOut: bigint; maxSharesIn: bigint; limitPriceBps: bigint; deadline: bigint }): Promise<bigint>;
  /** Queues the plan trace. `action` is the last leg's real direction. */
  publishTrace(a: { marketId: bigint; action: "buy" | "sell"; traceHash: string; cid: string }): Promise<void>;
}

export interface ExecutorDeps {
  chain: ArbChain;
  journal: ArbJournal;
  traceStore: TraceStore;
  /** ARB_MAX_LEG_LOSS: how much more a leg may cost than planned. */
  maxLegLoss: bigint;
  /** ARB_MAX_UNWIND_RETRIES */
  maxUnwindRetries: number;
  now: () => number;
  log?: (event: string, fields?: Record<string, unknown>) => void;
  /** #368: profit thresholds the re-sized leg two must still clear. */
  thresholds?: { minProfit: bigint; minProfitBps: bigint };
  /** #368: ledger seconds of headroom per v2 leg deadline (default 30). */
  legDeadlineSecs?: number;
  /** #368: unwinds never realize below this share (bps) of leg one's cost. */
  unwindFloorBps?: bigint;
  /** #368: explicit stroop budget that may relax the unwind floor per retry. */
  unwindAcceptLoss?: bigint;
  /** #368: prefer `chain.router` when present. */
  useRouter?: boolean;
  /** #368: enqueue a trace into the shared pending-trace queue (#349). */
  pendingTrace?: (t: { marketId: bigint; action: string; traceHash: string; cid: string }) => void;
}

export interface ArbResult {
  planId: string;
  status: ArbStatus;
  leg1?: { collateral: bigint; shares: bigint };
  leg2?: { collateral: bigint; shares: bigint };
  unwind?: { collateralOut: bigint; sharesIn: bigint };
  reason?: string;
}

export function planIdOf(plan: ArbPlan): string {
  return `${plan.relationId}:${plan.graphHash.slice(0, 12)}:${plan.snapshots.map((s) => `${s.id}@${s.reserveYes}/${s.reserveNo}`).join(",")}`;
}

/**
 * The most collateral selling at most `shares` returns, exactly. The
 * closed-form collateralOutForShares ignores calc_sell's rounding, so it can
 * need one share more than is held (or reject a small pool outright), so this
 * binary-searches calcSell directly. collateral_out is always below rOther.
 */
export function sellableCollateral(rSold: bigint, rOther: bigint, shares: bigint, feeBps: bigint): bigint {
  const sharesIn = (c: bigint): bigint | undefined => {
    try {
      return calcSell(rSold, rOther, c, feeBps).sharesIn;
    } catch (err) {
      if (err instanceof MathError) return undefined;
      throw err;
    }
  };
  let hi = rOther;
  let lo = 0n;
  // Invariant: lo sells within `shares` (or is 0); hi does not.
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    const n = sharesIn(mid);
    if (n !== undefined && n <= shares) lo = mid;
    else hi = mid;
  }
  if (lo === 0n) throw new MathError("nothing sellable");
  return lo;
}

const sideShares = (p: { yes: bigint; no: bigint }, side: Side) => (side === "Yes" ? p.yes : p.no);

function buyCostNow(m: MarketSnapshot, leg: ArbLeg): bigint {
  const [rB, rO] = leg.outcome === "Yes" ? [m.reserveYes, m.reserveNo] : [m.reserveNo, m.reserveYes];
  return collateralForShares(rB, rO, leg.shares, m.feeBps);
}

/** Exact cost of `shares` of `side` in `m` (#368 re-sizing). */
function buyCostFor(m: MarketSnapshot, side: Side, shares: bigint): bigint {
  const [rB, rO] = side === "Yes" ? [m.reserveYes, m.reserveNo] : [m.reserveNo, m.reserveYes];
  return collateralForShares(rB, rO, shares, m.feeBps);
}

/** market-core's definitive v2 rejections: no state changed, nothing to reconcile. */
function definitiveNonFill(err: string): boolean {
  return /deadline|expired|limit[_ ]?price|LimitPriceExceeded|DeadlineExpired/i.test(err);
}

class Run {
  readonly result: ArbResult;
  readonly deadlineSecs: number;
  constructor(
    readonly plan: ArbPlan,
    readonly d: ExecutorDeps,
    readonly planId: string,
    readonly limits: LegLimits,
  ) {
    this.result = { planId, status: "aborted" };
    this.deadlineSecs = d.legDeadlineSecs ?? 30;
  }

  journal(step: ArbStep, data?: Record<string, unknown>): void {
    this.d.journal.append({ planId: this.planId, step, at: this.d.now(), v: ARB_JOURNAL_SCHEMA_VERSION, data });
    this.d.log?.("ARB_STEP", { planId: this.planId, step, ...data });
  }

  /** A fresh ledger-time deadline, computed at submission time (#368). */
  async deadline(): Promise<bigint> {
    return (await this.d.chain.ledgerTime()) + BigInt(this.deadlineSecs);
  }

  /** Publishes a trace for this plan and enqueues it as pending (#349 hook). */
  async trace(action: string, inputs: Record<string, unknown>, marketId: bigint): Promise<void> {
    const built = buildTrace({
      agent: "trader",
      marketId: Number(marketId),
      action,
      reasoning: `arbitrage ${this.plan.relationType} ${this.plan.relationId}`,
      inputs,
    });
    const { cid } = await this.d.traceStore.put(built.hash, built.json);
    this.d.pendingTrace?.({ marketId, action, traceHash: built.hash, cid });
    await this.d.chain.publishTrace({ marketId, traceHash: built.hash, cid });
    this.journal("trace:published", { action, traceHash: built.hash, cid });
  }

  /** The atomic router path, when configured and available (#368/#291). */
  async tryRouter(): Promise<boolean> {
    if (!this.d.useRouter || !this.d.chain.router) return false;
    try {
      const fills = await this.d.chain.router(this.plan, this.limits, await this.deadline());
      this.result.leg1 = { collateral: this.plan.legs[0].collateral, shares: fills.leg1Shares };
      this.result.leg2 = { collateral: this.plan.legs[1].collateral, shares: fills.leg2Shares };
      this.journal("router:done", { leg1Shares: fills.leg1Shares, leg2Shares: fills.leg2Shares });
      this.result.status = "completed";
      return true;
    } catch (err) {
      this.journal("router:failed", { error: message(err) });
      return false;
    }
  }

  async leg1(): Promise<boolean> {
    const leg = this.plan.legs[0];
    let collateral: bigint;
    try {
      collateral = buyCostNow(await this.d.chain.market(leg.marketId), leg);
    } catch (err) {
      return this.abort(`leg one cannot be re-quoted: ${message(err)}`);
    }
    if (collateral - leg.collateral > this.d.maxLegLoss) {
      return this.abort(`leg one moved by ${collateral - leg.collateral} before submission, more than ARB_MAX_LEG_LOSS`);
    }
    // Verify locally against the same-transaction quote before submitting:
    // a pool already past the limit aborts without spending a submission.
    if (!buyWithinLimit(collateral, leg.shares, this.limits.leg1Bps)) {
      return this.abort(`leg one quote violates its limit price (${this.limits.leg1Bps} bps)`);
    }
    const before = sideShares(await this.d.chain.position(leg.marketId), leg.outcome);
    this.journal("leg1:intent", { collateral, positionBefore: before, limitPriceBps: this.limits.leg1Bps });
    try {
      const shares = await this.d.chain.buy({
        marketId: leg.marketId,
        outcome: leg.outcome,
        collateralIn: collateral,
        minSharesOut: leg.shares,
        limitPriceBps: this.limits.leg1Bps,
        deadline: await this.deadline(),
      });
      this.result.leg1 = { collateral, shares };
      this.journal("leg1:done", { collateral, shares });
      return true;
    } catch (err) {
      const error = message(err);
      if (definitiveNonFill(error)) {
        // Deadline/limit bounds are checked before any state change.
        this.journal("leg1:expired", { error });
        return this.abort(`leg one definitively not filled: ${error}`);
      }
      // An error does not prove the buy did not land: check the position.
      return this.settleLeg1(collateral, before, error);
    }
  }

  async settleLeg1(collateral: bigint, before: bigint, error: string): Promise<boolean> {
    const leg = this.plan.legs[0];
    const delta = sideShares(await this.d.chain.position(leg.marketId), leg.outcome) - before;
    if (delta >= leg.shares) {
      this.result.leg1 = { collateral, shares: delta };
      this.journal("leg1:done", { collateral, shares: delta, reconciled: true });
      return true;
    }
    this.journal("leg1:failed", { error });
    return this.abort(`leg one failed: ${error}`);
  }

  /**
   * Leg two buys the *actual* leg-one fill, not the planned share count: an
   * over- or under-fill changes the hedge size, and its exact cost is
   * recomputed from fresh reserves. The re-sized plan must still clear the
   * configured minimum profit, else leg one is unwound (#368).
   */
  async leg2(): Promise<void> {
    const filled = this.result.leg1?.shares ?? this.plan.legs[0].shares;
    const leg = this.plan.legs[1];
    const market = await this.d.chain.market(leg.marketId);
    let shares = this.plan.shares;
    let collateral = buyCostNow(market, leg);
    if (filled !== this.plan.shares) {
      shares = filled;
      collateral = buyCostFor(market, leg.outcome, filled);
      const leg1Cost = this.result.leg1?.collateral ?? this.plan.legs[0].collateral;
      const payoutGain = (this.plan.payoutGain * filled) / this.plan.shares;
      const profit = payoutGain - (leg1Cost + collateral);
      const profitBps = collateral + leg1Cost > 0n ? (profit * BPS) / (leg1Cost + collateral) : 0n;
      this.journal("leg2:resized", { shares, collateral, profit, profitBps });
      const thresholds = this.d.thresholds;
      if (thresholds && (profit < thresholds.minProfit || profitBps < thresholds.minProfitBps)) {
        return this.unwind(`re-sized plan yields ${profit} stroops (${profitBps} bps), below the configured minimum`);
      }
    }
    const adverse = collateral - leg.collateral;
    if (adverse > this.d.maxLegLoss) {
      return this.unwind(`leg two moved against the plan by ${adverse}, more than ARB_MAX_LEG_LOSS=${this.d.maxLegLoss}`);
    }
    if (!buyWithinLimit(collateral, shares, this.limits.leg2Bps)) {
      return this.unwind(`leg two quote violates its limit price (${this.limits.leg2Bps} bps)`);
    }
    const before = sideShares(await this.d.chain.position(leg.marketId), leg.outcome);
    this.journal("leg2:intent", { collateral, shares, positionBefore: before, limitPriceBps: this.limits.leg2Bps });
    try {
      const got = await this.d.chain.buy({
        marketId: leg.marketId,
        outcome: leg.outcome,
        collateralIn: collateral,
        minSharesOut: shares,
        limitPriceBps: this.limits.leg2Bps,
        deadline: await this.deadline(),
      });
      this.result.leg2 = { collateral, shares: got };
      this.journal("leg2:done", { collateral, shares: got });
      this.result.status = "completed";
    } catch (err) {
      const error = message(err);
      if (definitiveNonFill(error)) {
        this.journal("leg2:expired", { error });
        return this.unwind(`leg two definitively not filled: ${error}`);
      }
      await this.settleLeg2(collateral, shares, before, error);
    }
  }

  async settleLeg2(collateral: bigint, shares: bigint, before: bigint, error: string): Promise<void> {
    const leg = this.plan.legs[1];
    const delta = sideShares(await this.d.chain.position(leg.marketId), leg.outcome) - before;
    if (delta >= shares) {
      this.result.leg2 = { collateral, shares: delta };
      this.journal("leg2:done", { collateral, shares: delta, reconciled: true });
      this.result.status = "completed";
      return;
    }
    this.journal("leg2:failed", { error });
    return this.unwind(`leg two failed: ${error}`);
  }

  /**
   * Price-bounded unwind (#368). `minProceeds` is the floor share of leg
   * one's average cost; `ARB_UNWIND_ACCEPT_LOSS` relaxes it stepwise across
   * the retry budget. When even the largest partial sell cannot meet the
   * floor, the unwind is deferred (`unwind:deferred`) for the next tick —
   * never dumped into a thin pool.
   */
  async unwind(reason: string, shares = this.result.leg1?.shares ?? this.plan.legs[0].shares): Promise<void> {
    const leg = this.plan.legs[0];
    const cost = this.result.leg1?.collateral ?? leg.collateral;
    const floorBps = this.d.unwindFloorBps ?? BPS;
    const budget = this.d.unwindAcceptLoss ?? 0n;
    this.result.reason = reason;
    for (let attempt = 1; attempt <= this.d.maxUnwindRetries; attempt++) {
      const relaxBps = budget > 0n && shares > 0n ? (budget * BPS) / (shares * BigInt(this.d.maxUnwindRetries)) * BigInt(attempt) : 0n;
      const minProceeds = unwindFloorProceeds(cost, floorBps, relaxBps);
      const limitBps = unwindLimitBps(cost, shares, floorBps, relaxBps);
      const before = sideShares(await this.d.chain.position(leg.marketId), leg.outcome);
      let collateralOut: bigint;
      let sellShares = shares;
      try {
        const m = await this.d.chain.market(leg.marketId);
        const [rS, rO] = leg.outcome === "Yes" ? [m.reserveYes, m.reserveNo] : [m.reserveNo, m.reserveYes];
        collateralOut = sellableCollateral(rS, rO, sellShares, m.feeBps);
        if (collateralOut < minProceeds) {
          // Try the largest share count whose full sell still clears the
          // floor; below that, defer rather than dump.
          let hi = sellShares;
          let lo = 0n;
          while (hi - lo > 1n) {
            const mid = (lo + hi) / 2n;
            const c = sellableCollateral(rS, rO, mid, m.feeBps);
            if (c >= minProceeds) lo = mid;
            else hi = mid;
          }
          if (lo <= 0n) {
            this.journal("unwind:deferred", { attempt, minProceeds, reason });
            continue;
          }
          sellShares = lo;
          collateralOut = sellableCollateral(rS, rO, sellShares, m.feeBps);
        }
        if (!sellWithinLimit(collateralOut, sellShares, limitBps)) {
          this.journal("unwind:deferred", { attempt, limitBps, reason });
          continue;
        }
      } catch (err) {
        this.journal("unwind:failed", { attempt, error: message(err) });
        continue;
      }
      this.journal("unwind:intent", { attempt, collateralOut, shares: sellShares, positionBefore: before, reason, limitPriceBps: limitBps });
      try {
        const sharesIn = await this.d.chain.sell({
          marketId: leg.marketId,
          outcome: leg.outcome,
          collateralOut,
          maxSharesIn: sellShares,
          limitPriceBps: limitBps,
          deadline: await this.deadline(),
        });
        this.result.unwind = { collateralOut, sharesIn };
        this.journal("unwind:done", { collateralOut, sharesIn });
        this.result.status = "unwound";
        return;
      } catch (err) {
        const sold = before - sideShares(await this.d.chain.position(leg.marketId), leg.outcome);
        if (sold > 0n) {
          this.result.unwind = { collateralOut, sharesIn: sold };
          this.journal("unwind:done", { collateralOut, sharesIn: sold, reconciled: true });
          this.result.status = "unwound";
          return;
        }
        this.journal("unwind:failed", { attempt, error: message(err) });
      }
    }
    if (this.d.journal.entries().some((e) => e.planId === this.planId && e.step === "unwind:deferred")) {
      this.result.status = "unwind-deferred";
      this.d.log?.("ARB_UNWIND_DEFERRED", { planId: this.planId, market: leg.marketId, shares });
      return;
    }
    this.result.status = "unwind-failed";
    this.d.log?.("ARB_UNHEDGED", { planId: this.planId, market: leg.marketId, shares });
  }

  abort(reason: string): false {
    this.result.status = "aborted";
    this.result.reason = reason;
    return false;
  }

  /** Closes the run: an executed or unwound plan publishes its result trace. */
  async finish(): Promise<ArbResult> {
    const status = this.result.status;
    if (status === "completed" || status === "unwound") {
      // An unwind ends with a sell; a completed plan's legs are buys.
      const action = status === "unwound" ? "sell" : "buy";
      const built = buildTrace({
        agent: "trader",
        marketId: Number(this.plan.legs[0].marketId),
        action,
        reasoning: `arbitrage ${this.plan.relationType} ${this.plan.relationId}: ${status}${this.result.reason ? ` (${this.result.reason})` : ""}`,
        inputs: {
          relation: { id: this.plan.relationId, type: this.plan.relationType },
          graphHash: this.plan.graphHash,
          result: this.result,
        },
      });
      try {
        const { cid } = await this.d.traceStore.put(built.hash, built.json);
        await this.d.chain.publishTrace({ marketId: this.plan.legs[0].marketId, action, traceHash: built.hash, cid });
        this.journal("trace:published", { traceHash: built.hash, cid });
      } catch (err) {
        // The legs are settled either way; a failed trace is reported, not retried here.
        this.d.log?.("ARB_TRACE_FAILED", { planId: this.planId, error: message(err) });
      }
    }
    this.journal("closed", { status, reason: this.result.reason });
    return this.result;
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function executeArbPlan(plan: ArbPlan, d: ExecutorDeps, limits: LegLimits): Promise<ArbResult> {
  const run = new Run(plan, d, planIdOf(plan), limits);
  run.journal("planned", { plan });
  try {
    // Trace before action (#368): the plan's reasoning is on-chain before the
    // first leg can move treasury capital.
    await run.trace("buy", { relation: { id: plan.relationId, type: plan.relationType }, graphHash: plan.graphHash, snapshots: plan.snapshots, plan, limits }, plan.legs[0].marketId);
  } catch (err) {
    // Without the pre-action trace the plan must not trade.
    run.abort(`plan trace could not be published: ${message(err)}`);
    run.journal("closed", { status: run.result.status, reason: run.result.reason });
    return run.result;
  }
  if (await run.tryRouter()) {
    run.journal("closed", { status: run.result.status });
    return run.result;
  }
  if (await run.leg1()) await run.leg2();
  return run.finish();
}

/**
 * Finishes every plan the journal shows as not closed: a crash between steps
 * leaves a "planned", an intent, or a done without its successor. Ambiguous
 * submissions are settled by reading the treasury's position; definitive v2
 * rejections (`leg*:expired`) and deferred unwinds are resumed or closed
 * without redundant chain reads (#368).
 */
export async function recoverArbitrage(d: ExecutorDeps, limits: LegLimits): Promise<ArbResult[]> {
  const byPlan = new Map<string, JournalEntry[]>();
  for (const e of d.journal.entries()) {
    if (e.step !== undefined && !KNOWN_STEPS.has(e.step)) {
      throw new Error(`unknown arbitrage journal step ${String(e.step)} (schema ${e.v ?? 1}); rotate ARB_JOURNAL_FILE`);
    }
    byPlan.set(e.planId, [...(byPlan.get(e.planId) ?? []), e]);
  }
  const results: ArbResult[] = [];
  for (const [planId, entries] of byPlan) {
    if (entries.some((e) => e.step === "closed")) continue;
    const planned = entries.find((e) => e.step === "planned");
    if (!planned) continue;
    const run = new Run(planned.data!.plan as ArbPlan, d, planId, limits);
    const last = (step: ArbStep) => [...entries].reverse().find((e) => e.step === step);
    const has = (step: ArbStep) => last(step) !== undefined;
    d.log?.("ARB_RECOVER", { planId, last: entries.at(-1)!.step });

    if (has("unwind:done")) run.result.status = "unwound";
    else if (has("leg2:done")) run.result.status = "completed";
    else if (has("unwind:deferred") && !has("unwind:intent")) {
      // Deferred last tick: retry the unwind with a fresh floor check.
      await run.unwind("resuming a deferred unwind");
    } else if (has("unwind:intent")) {
      const u = last("unwind:intent")!.data!;
      await run.unwind(String(u.reason), u.shares as bigint);
    } else if (has("leg2:intent")) {
      const i = last("leg2:intent")!.data!;
      run.result.leg1 = last("leg1:done")!.data as { collateral: bigint; shares: bigint };
      await run.settleLeg2(i.collateral as bigint, (i.shares as bigint) ?? (planned.data!.plan as ArbPlan).shares, i.positionBefore as bigint, "interrupted after submission");
    } else if (has("leg1:done")) {
      run.result.leg1 = last("leg1:done")!.data as { collateral: bigint; shares: bigint };
      await run.leg2();
    } else if (has("leg1:intent")) {
      const i = last("leg1:intent")!.data!;
      if (await run.settleLeg1(i.collateral as bigint, i.positionBefore as bigint, "interrupted after submission")) await run.leg2();
    } else if (has("leg1:expired") || has("leg2:expired")) {
      // Definitive non-fills: nothing landed, nothing to reconcile.
      run.abort("interrupted after a definitive v2 rejection");
    } else {
      run.abort("interrupted before leg one was submitted");
    }
    results.push(await run.finish());
  }
  return results;
}
