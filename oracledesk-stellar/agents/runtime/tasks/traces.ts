/**
 * Pending-trace bookkeeping shared by the maker and trader tasks. A trace is
 * recorded as pending *before* its `publish_trace` submission and marked
 * published after, so a crash between a trade and its trace leaves a record
 * the next tick publishes instead of silently losing it.
 *
 * #482: one stuck trace must never block the others. Every pending trace is
 * isolated: terminal registry errors reject it, transient errors back it off
 * exponentially (`nextAttemptAt`) and after `maxAttempts` it moves to `dead`,
 * and a failure that may have reached the network is checked on-chain before
 * the trace is re-sent. `publishPendingTraces` returns a report instead of
 * throwing, so the caller's own trace is the only one it waits on (`only`).
 */
import type { StellarAdapter } from "../../stellar/adapter.js";
import { NotSubmittedError } from "../../stellar/adapter.js";
import { redactString } from "../../core/redact.js";
import { AGENT_LEVEL_TRACE_ERRORS, terminalTraceError } from "../../core/trace.js";
import { KilledError } from "../kill-switch.js";
import { AbortedError, type TaskContext } from "../runtime.js";
import type { Priority } from "../scheduler.js";

export const TRACES = "traces";

/** Transient publish failures tolerated before a trace is declared dead. */
export const DEFAULT_TRACE_MAX_ATTEMPTS = 8;
export const DEFAULT_TRACE_BACKOFF_BASE_MS = 30_000;
export const DEFAULT_TRACE_BACKOFF_MAX_MS = 3_600_000;

export interface PendingTrace {
  /** Publishing agent. Each agent drains only its own traces (#349). */
  agent?: string;
  marketId: bigint;
  action: string;
  traceHash: string;
  cid: string;
  decisionHash?: string;
  traceId?: bigint;
  /** `rejected`: the registry refused it with a terminal error (#322);
   * `dead`: transient failures exhausted `maxAttempts` (#482). */
  status: "pending" | "published" | "rejected" | "dead";
  rejection?: string;
  attempts: number;
  /** Monotonic enqueue order (#349); the chain publisher drains oldest first. */
  enqueuedAt?: number;
  /** Chained publishes: the chain position and trace id it landed at. */
  seq?: bigint;
  /** Transient-failure backoff: not retried before this time (ms). */
  nextAttemptAt?: number;
  /** Redacted, truncated message of the last transient failure (#482). */
  lastError?: string;
  /** The last failure may have reached the network: check on-chain before re-sending. */
  maybeLanded?: boolean;
  /** Part of an ordered chain (#349): a transient failure stops the drain. */
  chained?: boolean;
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

export interface PublishOptions {
  /** Publish only this state key, ignoring its `nextAttemptAt` backoff. */
  only?: string;
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** #479: scheduler priority/deadline inherited by the caller's submission. */
  priority?: Priority;
  deadlineMs?: number;
}

export interface PublishReport {
  published: string[];
  failed: string[];
  dead: string[];
  deferred: string[];
}

type TracePublisher = Pick<StellarAdapter, "agent" | "publishTrace">
  & Partial<Pick<StellarAdapter, "publishDecisionTrace" | "findTraceByHash">>;

/** Errors that must propagate: they are about the runtime, not the trace. */
function isControlError(err: unknown): boolean {
  return err instanceof KilledError || err instanceof AbortedError;
}

const MAX_LAST_ERROR = 500;

function lastErrorOf(err: unknown): string {
  return redactString(err instanceof Error ? err.message : String(err)).slice(0, MAX_LAST_ERROR);
}

/**
 * Whether a trace with `t.traceHash` from this agent is already on-chain —
 * e.g. the publish landed but the state write was lost. Returns the recovered
 * trace id (needed by decision traces) or undefined. Adapters without
 * `findTraceByHash` cannot check, so the trace is re-sent.
 */
async function alreadyOnChain(
  adapter: TracePublisher,
  t: PendingTrace,
): Promise<bigint | undefined> {
  if (typeof adapter.findTraceByHash !== "function") return undefined;
  try {
    return await adapter.findTraceByHash({
      agent: adapter.agent,
      marketId: t.marketId,
      traceHash: Buffer.from(t.traceHash, "hex"),
    });
  } catch (err) {
    // An unreadable registry is not proof of absence; let the publish try.
    return undefined;
  }
}

/**
 * Legacy (unchained) publishing. Never throws because of an individual
 * trace: every failure is recorded on the trace and reported. Only
 * kill/shutdown errors propagate. `opts.only` publishes a single trace —
 * the caller is about to act on it — and bypasses its backoff.
 */
export async function publishPendingTraces(
  adapter: TracePublisher,
  ctx: TaskContext,
  opts: PublishOptions = {},
): Promise<PublishReport> {
  const report: PublishReport = { published: [], failed: [], dead: [], deferred: [] };
  const maxAttempts = opts.maxAttempts ?? DEFAULT_TRACE_MAX_ATTEMPTS;
  const backoffBaseMs = opts.backoffBaseMs ?? DEFAULT_TRACE_BACKOFF_BASE_MS;
  const backoffMaxMs = opts.backoffMaxMs ?? DEFAULT_TRACE_BACKOFF_MAX_MS;

  const markPublished = (key: string, t: PendingTrace, traceId?: bigint) => {
    const updated: PendingTrace = {
      ...t,
      status: "published",
      attempts: t.attempts + 1,
      ...(traceId === undefined ? {} : { traceId }),
      maybeLanded: undefined,
      lastError: undefined,
    };
    ctx.state.set<PendingTrace>(TRACES, key, updated);
    ctx.log.info("TRACE_PUBLISHED", { key, traceId });
    report.published.push(key);
  };

  const backoff = (attempts: number) => Math.min(backoffBaseMs * 2 ** (attempts - 1), backoffMaxMs);

  // pendingTraces orders by enqueuedAt (insertion order), not by key: keys
  // start with marketId, so key order would reorder unrelated traces.
  for (const [key, t] of pendingTraces(ctx, adapter.agent)) {
    if (ctx.signal.aborted) break;
    if (opts.only && key !== opts.only) continue;
    if (!opts.only && (t.nextAttemptAt ?? 0) > ctx.now()) {
      report.deferred.push(key);
      continue;
    }
    try {
      // The previous attempt may have landed with its state write lost:
      // check the chain before re-sending, or a retry becomes TraceAlreadyBound.
      if (t.maybeLanded) {
        const found = await alreadyOnChain(adapter, t);
        if (found !== undefined) {
          markPublished(key, t, found);
          continue;
        }
      }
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
        // #479: trace publishes are "normal" unless the caller passed its
        // own priority (e.g. a dispute trace published with the dispute).
        { priority: opts.priority ?? "normal", deadlineMs: opts.deadlineMs },
      );
      let traceId: bigint | undefined;
      if (t.decisionHash) {
        if (!res || typeof (res as { traceId?: unknown }).traceId !== "bigint") {
          throw new Error("publishDecisionTrace did not return a trace id");
        }
        traceId = (res as { traceId: bigint }).traceId;
      }
      markPublished(key, t, traceId);
    } catch (err) {
      if (isControlError(err) || ctx.signal.aborted) throw err;
      // #322 + #482: terminal registry errors can never succeed on retry.
      const rejection = terminalTraceError(err);
      if (rejection) {
        ctx.state.set<PendingTrace>(TRACES, key, {
          ...t,
          status: "rejected",
          rejection,
          attempts: t.attempts + 1,
          maybeLanded: undefined,
        });
        ctx.log.warn("TRACE_REJECTED", { key, rejection, err });
        if (AGENT_LEVEL_TRACE_ERRORS.has(rejection)) {
          ctx.log.error("TRACE_AGENT_INACTIVE", { key, agent: adapter.agent, rejection, err });
        }
        continue;
      }
      const attempts = t.attempts + 1;
      const dead = attempts >= maxAttempts;
      ctx.state.set<PendingTrace>(TRACES, key, {
        ...t,
        attempts,
        status: dead ? "dead" : "pending",
        nextAttemptAt: ctx.now() + backoff(attempts),
        lastError: lastErrorOf(err),
        maybeLanded: !(err instanceof NotSubmittedError),
      });
      ctx.log[dead ? "error" : "warn"](dead ? "TRACE_DEAD" : "TRACE_PUBLISH_FAILED", { key, attempts, err });
      (dead ? report.dead : report.failed).push(key);
      // A chained trace failing transiently must keep strict order: stop the
      // drain so later (possibly chained) traces are not published ahead of it.
      if (t.chained) break;
    }
  }
  return report;
}
