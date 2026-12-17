/**
 * Pending-trace bookkeeping shared by the maker and trader tasks. A trace is
 * recorded as pending *before* its `publish_trace` submission and marked
 * published after, so a crash between a trade and its trace leaves a record
 * the next tick publishes instead of silently losing it.
 */
import type { StellarAdapter } from "../../stellar/adapter.js";
import type { TaskContext } from "../runtime.js";
import { terminalTraceError } from "../../core/trace.js";

export const TRACES = "traces";

export interface PendingTrace {
  /** Publishing agent. Each agent drains only its own traces (#349). */
  agent?: string;
  marketId: bigint;
  action: string;
  traceHash: string;
  cid: string;
  decisionHash?: string;
  traceId?: bigint;
  /** `rejected`: the registry refused it with a terminal error (#322). */
  status: "pending" | "published" | "rejected";
  rejection?: string;
  attempts: number;
  /** Monotonic enqueue order (#349); the chain publisher drains oldest first. */
  enqueuedAt?: number;
  /** Chained publishes: the chain position and trace id it landed at. */
  seq?: bigint;
  /** Transient-failure backoff: not retried before this time (ms). */
  nextAttemptAt?: number;
}

export const traceKey = (t: Pick<PendingTrace, "marketId" | "action" | "traceHash">) => `${t.marketId}:${t.action}:${t.traceHash}`;

/**
 * The single enqueue point for every agent trace. A trace hash already queued
 * (in any state) is not queued again: publishing it twice would extend the
 * chain with a duplicate.
 */
export function recordPendingTrace(ctx: TaskContext, t: Omit<PendingTrace, "status" | "attempts" | "enqueuedAt">): void {
  let last = 0;
  for (const [, e] of ctx.state.entries<PendingTrace>(TRACES)) {
    if (e.traceHash === t.traceHash) return;
    last = Math.max(last, e.enqueuedAt ?? 0);
  }
  ctx.state.set<PendingTrace>(TRACES, traceKey(t), { ...t, status: "pending", attempts: 0, enqueuedAt: Math.max(ctx.now?.() ?? 0, last + 1) });
}

/** An entry `agent` may publish. Entries from before #349 carry no agent. */
export const ownedBy = (agent: string) => (t: PendingTrace) => t.agent === undefined || t.agent === agent;

/** Pending entries `agent` may publish, oldest first. */
export function pendingTraces(ctx: TaskContext, agent: string): Array<[string, PendingTrace]> {
  const mine = ownedBy(agent);
  return ctx.state
    .entries<PendingTrace>(TRACES)
    .filter(([, t]) => t.status === "pending" && mine(t))
    .sort(([, a], [, b]) => (a.enqueuedAt ?? 0) - (b.enqueuedAt ?? 0));
}

/** Legacy (unchained) publishing. `only` restricts which entries it handles. */
export async function publishPendingTraces(
  adapter: Pick<StellarAdapter, "agent" | "publishTrace">
    & Partial<Pick<StellarAdapter, "publishDecisionTrace">>,
  ctx: TaskContext,
  only: (t: PendingTrace) => boolean = () => true,
): Promise<void> {
  const mine = ownedBy(adapter.agent);
  for (const [key, t] of ctx.state.entries<PendingTrace>(TRACES)) {
    if (t.status !== "pending" || ctx.signal.aborted || !only(t) || !mine(t)) continue;
    try {
      if (t.decisionHash && typeof adapter.publishDecisionTrace !== "function") {
        throw new Error("adapter cannot publish decision traces");
      }
      const res = await ctx.submit(
        () =>
          t.decisionHash
            ? adapter.publishDecisionTrace!({
                agent: adapter.agent,
                marketId: t.marketId,
                action: t.action,
                traceHash: t.traceHash,
                ipfsCid: t.cid,
                decisionHash: t.decisionHash!,
              })
            : adapter.publishTrace({
                agent: adapter.agent,
                market_id: t.marketId,
                action: t.action,
                trace_hash: Buffer.from(t.traceHash, "hex"),
                ipfs_cid: t.cid,
              }),
        `trace:${key}`,
      );
      const updated: PendingTrace = { ...t, status: "published", attempts: t.attempts + 1 };
      if (t.decisionHash) {
        if (!res || typeof (res as { traceId?: unknown }).traceId !== "bigint") {
          throw new Error("publishDecisionTrace did not return a trace id");
        }
        updated.traceId = (res as { traceId: bigint }).traceId;
      }
      ctx.state.set<PendingTrace>(TRACES, key, updated);
      ctx.log.info("TRACE_PUBLISHED", { key, res });
    } catch (err) {
      // #322: a terminal registry error (e.g. a Buy trace that landed after
      // the grace window) will fail the same way forever, so drop the trace
      // instead of retrying it on every tick.
      const rejection = terminalTraceError(err);
      if (rejection) {
        ctx.state.set<PendingTrace>(TRACES, key, {
          ...t,
          status: "rejected",
          rejection,
          attempts: t.attempts + 1,
        });
        ctx.log.warn("TRACE_REJECTED", { key, rejection, err });
        continue;
      }
      ctx.state.set<PendingTrace>(TRACES, key, { ...t, attempts: t.attempts + 1 });
      ctx.log.warn("TRACE_PUBLISH_FAILED", { key, attempts: t.attempts + 1, err });
      throw err;
    }
  }
}
