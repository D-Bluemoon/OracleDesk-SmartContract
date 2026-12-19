/**
 * Chained, signed trace publishing (#349).
 *
 * Every agent trace goes through `recordPendingTrace` and is drained here in
 * enqueue order. In chained mode each trace extends the agent's registry hash
 * chain (#52) with an Ed25519 attestation (#53):
 *
 *   expected_seq = head.seq + 1, prev_trace_hash = head.headHash
 *
 * The head is persisted under `traceChain:<agent>` and the runtime flushes
 * state after every `ctx.submit`, which is also the process-wide FIFO mutex,
 * so two tasks publishing for one agent can never fork the sequence. When the
 * local head is stale (a crash between submit and flush) the registry answers
 * `ChainHeadMismatch`; recovery then compares the on-chain head *hash* with
 * the trace being published, never just the sequence number.
 *
 * Errors: validation errors mark the trace `rejected` (no sequence number is
 * consumed, so later traces continue); transient errors keep it pending with
 * exponential backoff and stop this drain so order is kept; only
 * `AbortedError` propagates.
 */
import { buildTraceAttestationMessage } from "../../core/signing.js";
import { registryErrorName, TERMINAL_TRACE_ERRORS } from "../../core/trace.js";
import { ChainUnsupportedError, type ChainHeadRead, type StellarAdapter } from "../../stellar/adapter.js";
import type { TraceSigner } from "../../stellar/signers/trace-signer.js";
import { AbortedError, type TaskContext } from "../runtime.js";
import type { Priority } from "../scheduler.js";
import { pendingTraces, publishPendingTraces, TRACES, type PendingTrace, type PublishOptions } from "./traces.js";

export const TRACE_CHAIN = "traceChain";
export const TRACE_PUBLISH_BATCH = 10;
export const GENESIS_HASH = "00".repeat(32);
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 5 * 60_000;

export type TraceChainMode = "legacy" | "chained";

export interface ChainState {
  seq: bigint;
  headHash: string;
  headTraceId?: bigint;
  mode: TraceChainMode;
}

export interface TraceChainConfig {
  mode: TraceChainMode;
  signer?: TraceSigner;
  batch?: number;
  /** #482: legacy-path publish isolation knobs (max attempts, backoff). */
  publish?: PublishOptions;
}

export type ChainAdapter = Pick<
  StellarAdapter,
  "agent" | "mode" | "registryId" | "networkPassphrase" | "publishChainedTraceSigned" | "agentChainHead"
>;

/** Registry validation errors: the trace can never land as recorded (#349, #322). */
const REJECTED_ERRORS = { ...TERMINAL_TRACE_ERRORS, 3007: "EmptyCid", 3025: "InvalidKey", 3030: "CidTooLong" } as const;
const CHAIN_HEAD_MISMATCH = { 3008: "ChainHeadMismatch" } as const;

export class TraceChainConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraceChainConfigError";
  }
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

export function chainState(ctx: TaskContext, agent: string): ChainState | undefined {
  return ctx.state.get<ChainState>(TRACE_CHAIN, agent);
}

function adoptHead(ctx: TaskContext, agent: string, head: ChainHeadRead): ChainState {
  const st: ChainState = {
    seq: head.seq,
    headHash: head.seq === 0n ? GENESIS_HASH : hex(head.headHash),
    ...(head.headTraceId === undefined ? {} : { headTraceId: head.headTraceId }),
    mode: "chained",
  };
  ctx.state.set<ChainState>(TRACE_CHAIN, agent, st);
  // A pending trace whose hash is the on-chain head already landed.
  for (const [key, t] of pendingTraces(ctx, agent)) {
    if (head.seq > 0n && t.traceHash === st.headHash) {
      ctx.state.set<PendingTrace>(TRACES, key, { ...t, status: "published", seq: head.seq, traceId: head.headTraceId });
      ctx.log.info("TRACE_CHAIN_RECOVERED", { key, seq: head.seq });
    }
  }
  return st;
}

/**
 * Startup check. Legacy mode fails fast when the agent already chains (the
 * registry would refuse every unchained publish with ChainedAgentMustChain);
 * chained mode requires a signer whose key is bound to the agent on-chain.
 */
export async function ensureTraceChainReady(
  adapter: Pick<StellarAdapter, "agent" | "agentChainHead" | "getSigningKeys">,
  cfg: TraceChainConfig,
  log?: { info: (event: string, data?: Record<string, unknown>) => void },
): Promise<void> {
  let head: ChainHeadRead;
  try {
    head = await adapter.agentChainHead(adapter.agent);
  } catch (err) {
    // A registry without chains cannot hold one for this agent.
    if (cfg.mode === "legacy" && err instanceof ChainUnsupportedError) return;
    throw err;
  }
  if (cfg.mode === "legacy") {
    if (head.seq > 0n) {
      throw new TraceChainConfigError(
        `agent ${adapter.agent} already chains (head seq ${head.seq}); unchained publishes would be refused. Set TRACE_CHAIN_MODE=chained.`,
      );
    }
    return;
  }
  if (!cfg.signer) {
    throw new TraceChainConfigError("TRACE_CHAIN_MODE=chained needs TRACE_SIGNING_SECRET or TRACE_SIGNER_URL + TRACE_SIGNER_PUBKEY");
  }
  const bound = (await adapter.getSigningKeys(adapter.agent)).some((k) => Buffer.from(k).equals(Buffer.from(cfg.signer!.publicKey)));
  if (!bound) {
    throw new TraceChainConfigError(
      `trace signing key ${hex(cfg.signer.publicKey)} is not bound to ${adapter.agent} (get_signing_keys); refusing chained mode`,
    );
  }
  log?.info("TRACE_CHAIN_ENABLED", { agent: adapter.agent, headSeq: head.seq });
}

type Outcome = "published" | "rejected" | "deferred" | "dry-run";

async function publishOne(
  ctx: TaskContext,
  adapter: ChainAdapter,
  signer: TraceSigner,
  key: string,
  t: PendingTrace,
  publish?: PublishOptions,
  sched?: { priority?: Priority; deadlineMs?: number },
): Promise<Outcome> {
  const agent = adapter.agent;
  return ctx.submit(async () => {
    const landed = () => ctx.state.get<PendingTrace>(TRACES, key)?.status === "published";
    let st = chainState(ctx, agent) ?? adoptHead(ctx, agent, await adapter.agentChainHead(agent));
    // State was lost after this trace landed: publishing again would chain it twice.
    if (landed()) return "published";
    for (let retried = false; ; retried = true) {
      const expectedSeq = st.seq + 1n;
      if (adapter.mode !== "live") {
        ctx.log.info("TRACE_CHAIN_DRY_RUN", { key, expectedSeq });
        return "dry-run";
      }
      const traceHash = Buffer.from(t.traceHash, "hex");
      try {
        const msg = buildTraceAttestationMessage({
          networkPassphrase: adapter.networkPassphrase,
          registryId: adapter.registryId,
          agent,
          marketId: t.marketId,
          action: t.action,
          traceHash,
        });
        const signature = await signer.signAttestation(msg);
        const res = await adapter.publishChainedTraceSigned({
          agent,
          market_id: t.marketId,
          action: t.action,
          trace_hash: traceHash,
          ipfs_cid: t.cid,
          expected_seq: expectedSeq,
          prev_trace_hash: Buffer.from(st.headHash, "hex"),
          signing_key: Buffer.from(signer.publicKey),
          signature: Buffer.from(signature),
        });
        const traceId = res.dryRun ? undefined : BigInt(res.value);
        ctx.state.set<ChainState>(TRACE_CHAIN, agent, {
          seq: expectedSeq,
          headHash: t.traceHash,
          ...(traceId === undefined ? {} : { headTraceId: traceId }),
          mode: "chained",
        });
        ctx.state.set<PendingTrace>(TRACES, key, { ...t, status: "published", seq: expectedSeq, traceId, attempts: t.attempts + 1 });
        ctx.log.info("TRACE_PUBLISHED", { key, seq: expectedSeq, traceId });
        return "published";
      } catch (err) {
        if (err instanceof AbortedError) throw err;
        if (registryErrorName(err, CHAIN_HEAD_MISMATCH)) {
          const head = await adapter.agentChainHead(agent);
          st = adoptHead(ctx, agent, head);
          // The previous attempt landed; only its state flush was lost.
          if (landed()) return "published";
          ctx.log.warn("TRACE_CHAIN_HEAD_ADOPTED", { key, expectedSeq, headSeq: head.seq });
          if (!retried) continue;
        }
        const rejection = registryErrorName(err, REJECTED_ERRORS);
        if (rejection) {
          ctx.state.set<PendingTrace>(TRACES, key, { ...t, status: "rejected", rejection, attempts: t.attempts + 1 });
          ctx.log.warn("TRACE_REJECTED", { key, rejection, err });
          return "rejected";
        }
        const attempts = t.attempts + 1;
        // #482: after maxAttempts a chained trace is dead too; it stays at the
        // head of the queue conceptually but no longer blocks retries forever.
        const maxAttempts = publish?.maxAttempts;
        const dead = maxAttempts !== undefined && attempts >= maxAttempts;
        const base = publish?.backoffBaseMs ?? BACKOFF_BASE_MS;
        const max = publish?.backoffMaxMs ?? BACKOFF_MAX_MS;
        const nextAttemptAt = ctx.now() + Math.min(base * 2 ** (attempts - 1), max);
        ctx.state.set<PendingTrace>(TRACES, key, {
          ...t,
          attempts,
          status: dead ? "dead" : "pending",
          nextAttemptAt,
          lastError: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
          maybeLanded: true,
        });
        ctx.log[dead ? "error" : "warn"](dead ? "TRACE_DEAD" : "TRACE_PUBLISH_FAILED", { key, attempts, nextAttemptAt, err });
        return "deferred";
      }
    }
  }, `trace:${key}`, { priority: sched?.priority ?? "normal", deadlineMs: sched?.deadlineMs });
}

/**
 * Drains up to `batch` pending traces for `adapter.agent`. Legacy mode (or no
 * chain config) keeps the old unchained path. In chained mode every trace is
 * chained, decision traces included: the registry refuses any unchained
 * publish once the chain has started. It has no chained entrypoint that takes
 * a decision hash, so the hash is only kept in local state.
 */
export async function publishChain(
  ctx: TaskContext,
  adapter: Pick<StellarAdapter, "agent" | "mode" | "publishTrace"> & Partial<ChainAdapter & Pick<StellarAdapter, "publishDecisionTrace">>,
  chain?: TraceChainConfig,
  opts: { only?: string; priority?: Priority; deadlineMs?: number } = {},
): Promise<void> {
  if (!chain || chain.mode === "legacy") {
    // #482: the legacy publisher isolates failures per trace and returns a
    // report instead of throwing; log the summary and let the tick continue.
    const report = await publishPendingTraces(adapter, ctx, { ...chain?.publish, only: opts.only, priority: opts.priority, deadlineMs: opts.deadlineMs });
    if (report.failed.length + report.dead.length > 0) {
      ctx.log.warn("TRACE_PUBLISH_REPORT", { failed: report.failed, dead: report.dead, deferred: report.deferred });
    }
    return;
  }
  if (!chain.signer) throw new TraceChainConfigError("chained trace mode without a trace signer");
  if (!adapter.publishChainedTraceSigned || !adapter.agentChainHead || !adapter.registryId || !adapter.networkPassphrase) {
    throw new TraceChainConfigError("chained trace mode needs an adapter with publishChainedTraceSigned and agentChainHead");
  }
  const chained = adapter as ChainAdapter;
  let budget = chain.batch ?? TRACE_PUBLISH_BATCH;
  // `only` is ignored in chained mode: strict enqueue order is a chain
  // invariant, so the caller's trace publishes only when everything before it
  // has landed (#482 edge case for #349).
  for (const [key, t] of pendingTraces(ctx, adapter.agent)) {
    if (budget <= 0 || ctx.signal.aborted) return;
    if ((t.nextAttemptAt ?? 0) > ctx.now()) return; // keep enqueue order: wait for the backoff
    budget -= 1;
    const outcome = await publishOne(ctx, chained, chain.signer, key, t, chain.publish, opts);
    if (outcome === "deferred" || outcome === "dry-run") return;
  }
}
