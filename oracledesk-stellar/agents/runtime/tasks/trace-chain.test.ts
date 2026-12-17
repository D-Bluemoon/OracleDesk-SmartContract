import assert from "node:assert/strict";
import test from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { verifyTraceAttestation } from "../../core/signing.js";
import { ChainUnsupportedError } from "../../stellar/adapter.js";
import { localTraceSigner } from "../../stellar/signers/trace-signer.js";
import { AbortedError, type TaskContext } from "../runtime.js";
import { MemoryStateStore } from "../state.js";
import { chainState, ensureTraceChainReady, publishChain, TRACE_CHAIN, TraceChainConfigError, type ChainAdapter, type TraceChainConfig } from "./trace-chain.js";
import { recordPendingTrace, TRACES, type PendingTrace } from "./traces.js";

const signer = localTraceSigner(Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).secret());
const chained: TraceChainConfig = { mode: "chained", signer };
const address = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)).publicKey();
const MAKER = address(1);
const TRADER = address(2);
const hash = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

type Published = { seq: bigint; hash: string };
/** The registry's chain rules, in memory. `before`/`after` inject failures around a landing. */
class FakeRegistry {
  readonly chains = new Map<string, Published[]>();
  submissions = 0;
  before?: (hash: string) => void;
  after?: (hash: string) => void;

  chain = (agent: string) => this.chains.get(agent) ?? [];

  adapter(agent: string, mode: "live" | "dry-run" = "live") {
    const networkPassphrase = "Test SDF Network ; September 2015";
    const registryId = StrKey.encodeContract(Buffer.alloc(32, 3));
    return {
      agent,
      mode,
      networkPassphrase,
      registryId,
      publishTrace: async () => assert.fail("unchained publish in chained mode"),
      publishDecisionTrace: async () => assert.fail("unchained publish in chained mode"),
      agentChainHead: async () => {
        const head = this.chain(agent).at(-1);
        return { seq: head?.seq ?? 0n, headHash: Buffer.from(head?.hash ?? hash(0), "hex"), headTraceId: head && head.seq + 100n };
      },
      publishChainedTraceSigned: async (a: Parameters<ChainAdapter["publishChainedTraceSigned"]>[0]) => {
        this.submissions += 1;
        const h = a.trace_hash.toString("hex");
        this.before?.(h);
        const head = this.chain(agent).at(-1);
        if (a.expected_seq !== (head?.seq ?? 0n) + 1n || a.prev_trace_hash.toString("hex") !== (head?.hash ?? hash(0))) {
          throw new Error("HostError: Error(Contract, #3008)");
        }
        assert.ok(
          verifyTraceAttestation(a.signing_key, a.signature, { networkPassphrase, registryId, agent, marketId: a.market_id, action: a.action as never, traceHash: a.trace_hash }),
          "the registry would trap on this signature",
        );
        this.chains.set(agent, [...this.chain(agent), { seq: a.expected_seq, hash: h }]);
        this.after?.(h);
        return { dryRun: false, value: a.expected_seq + 100n };
      },
    } as unknown as ChainAdapter & Parameters<typeof publishChain>[1];
  }
}

function context(state = new MemoryStateStore()) {
  const events: string[] = [];
  const clock = { now: 1_000 };
  const log = (event: string) => void events.push(event);
  const ctx = {
    signal: new AbortController().signal,
    state,
    now: () => clock.now,
    submit: <T>(fn: () => Promise<T>) => fn(),
    log: { info: log, warn: log, error: log },
  } as unknown as TaskContext;
  return { ctx, state, clock, events };
}

const enqueue = (ctx: TaskContext, agent: string, n: number, extra: Partial<PendingTrace> = {}) =>
  recordPendingTrace(ctx, { agent, marketId: BigInt(n), action: "buy", traceHash: hash(n), cid: `ipfs://${n}`, ...extra });
const statusOf = (ctx: TaskContext, n: number) =>
  ctx.state.entries<PendingTrace>(TRACES).map(([, t]) => t).find((t) => t.traceHash === hash(n));

test("publishes in enqueue order with increasing seq", async () => {
  const reg = new FakeRegistry();
  const { ctx } = context();
  // Same clock tick and descending keys, so only enqueuedAt can give the order.
  for (const n of [9, 5, 1]) enqueue(ctx, MAKER, n);
  enqueue(ctx, MAKER, 5); // a duplicate is not queued twice
  await publishChain(ctx, reg.adapter(MAKER), chained);
  assert.deepEqual(reg.chain(MAKER), [{ seq: 1n, hash: hash(9) }, { seq: 2n, hash: hash(5) }, { seq: 3n, hash: hash(1) }]);
  assert.deepEqual(chainState(ctx, MAKER), { seq: 3n, headHash: hash(1), headTraceId: 103n, mode: "chained" });
  assert.equal(statusOf(ctx, 5)?.seq, 2n);
});

test("decision traces are chained too, and expose their trace id to the trade", async () => {
  const reg = new FakeRegistry();
  const { ctx } = context();
  enqueue(ctx, TRADER, 1, { decisionHash: hash(0xd) });
  await publishChain(ctx, reg.adapter(TRADER), chained);
  assert.equal(statusOf(ctx, 1)?.status, "published");
  assert.equal(statusOf(ctx, 1)?.traceId, 101n);
});

test("at most `batch` traces are published per call", async () => {
  const reg = new FakeRegistry();
  const { ctx } = context();
  for (const n of [1, 2, 3]) enqueue(ctx, MAKER, n);
  await publishChain(ctx, reg.adapter(MAKER), { ...chained, batch: 2 });
  assert.equal(reg.chain(MAKER).length, 2);
});

test("crash after submit before flush recovers by head hash", async () => {
  // Both with a stale local head and with the chain state lost altogether.
  for (const keepHead of [true, false]) {
    const reg = new FakeRegistry();
    const { ctx, state } = context();
    enqueue(ctx, MAKER, 1);
    await publishChain(ctx, reg.adapter(MAKER), chained);
    enqueue(ctx, MAKER, 2);
    const head = chainState(ctx, MAKER);
    const pending = statusOf(ctx, 2);
    await publishChain(ctx, reg.adapter(MAKER), chained);
    assert.equal(reg.chain(MAKER).length, 2);

    // Roll local state back to before the second flush.
    state.set(TRACES, `2:buy:${hash(2)}`, pending);
    state.set(TRACE_CHAIN, MAKER, keepHead ? head : undefined);
    enqueue(ctx, MAKER, 3);
    await publishChain(ctx, reg.adapter(MAKER), chained);
    assert.deepEqual(reg.chain(MAKER).map((t) => t.hash), [hash(1), hash(2), hash(3)], "trace 2 is neither repeated nor forked");
    assert.equal(statusOf(ctx, 2)?.status, "published");
    assert.equal(statusOf(ctx, 2)?.seq, 2n);
  }
});

test("a response lost after landing is reconciled on the next drain", async () => {
  const reg = new FakeRegistry();
  const { ctx, clock } = context();
  reg.after = () => { throw new Error("socket hang up"); };
  enqueue(ctx, MAKER, 1);
  await publishChain(ctx, reg.adapter(MAKER), chained);
  assert.equal(statusOf(ctx, 1)?.status, "pending");
  reg.after = undefined;
  clock.now += 60_000;
  await publishChain(ctx, reg.adapter(MAKER), chained);
  assert.equal(statusOf(ctx, 1)?.status, "published");
  assert.equal(reg.chain(MAKER).length, 1);
});

test("ChainHeadMismatch adopts on-chain head", async () => {
  const reg = new FakeRegistry();
  const { ctx, events } = context();
  ctx.state.set(TRACE_CHAIN, MAKER, { seq: 0n, headHash: hash(0), mode: "chained" });
  reg.chains.set(MAKER, [{ seq: 1n, hash: hash(0xa) }, { seq: 2n, hash: hash(0xb) }]);
  enqueue(ctx, MAKER, 1);
  await publishChain(ctx, reg.adapter(MAKER), chained);
  assert.deepEqual(reg.chain(MAKER).at(-1), { seq: 3n, hash: hash(1) });
  assert.equal(reg.submissions, 2, "one refusal, one retry");
  assert.ok(events.includes("TRACE_CHAIN_HEAD_ADOPTED"));
});

test("validation error marks rejected without blocking", async () => {
  const reg = new FakeRegistry();
  const { ctx } = context();
  reg.before = (h) => { if (h === hash(1)) throw new Error("HostError: Error(Contract, #3007)"); };
  enqueue(ctx, MAKER, 1);
  enqueue(ctx, MAKER, 2);
  await publishChain(ctx, reg.adapter(MAKER), chained);
  assert.equal(statusOf(ctx, 1)?.status, "rejected");
  assert.equal(statusOf(ctx, 1)?.rejection, "EmptyCid");
  assert.deepEqual(reg.chain(MAKER), [{ seq: 1n, hash: hash(2) }], "the rejected trace used no sequence number");
});

test("a transient error backs off and keeps the order, AbortedError propagates", async () => {
  const reg = new FakeRegistry();
  const { ctx, clock } = context();
  reg.before = () => { throw new Error("timeout"); };
  enqueue(ctx, MAKER, 1);
  enqueue(ctx, MAKER, 2);
  await publishChain(ctx, reg.adapter(MAKER), chained);
  await publishChain(ctx, reg.adapter(MAKER), chained);
  assert.equal(reg.submissions, 1, "the second drain waits for the backoff");
  assert.equal(statusOf(ctx, 1)?.nextAttemptAt, clock.now + 1_000);
  clock.now += 1_000;
  reg.before = () => { throw new AbortedError("shutdown"); };
  await assert.rejects(publishChain(ctx, reg.adapter(MAKER), chained), AbortedError);
  reg.before = undefined;
  await publishChain(ctx, reg.adapter(MAKER), chained);
  assert.deepEqual(reg.chain(MAKER).map((t) => t.hash), [hash(1), hash(2)]);
});

test("legacy mode with on-chain head > 0 fails fast", async () => {
  const at = (seq: bigint, keys = [Buffer.from(signer.publicKey)]) => ({
    agent: MAKER,
    agentChainHead: async () => ({ seq, headHash: Buffer.alloc(32) }),
    getSigningKeys: async () => keys,
  });
  await assert.rejects(ensureTraceChainReady(at(1n), { mode: "legacy" }), TraceChainConfigError);
  await ensureTraceChainReady(at(0n), { mode: "legacy" });
  await assert.rejects(ensureTraceChainReady(at(0n), { mode: "chained" }), /needs TRACE_SIGNING_SECRET/);
  await assert.rejects(ensureTraceChainReady(at(0n, []), chained), /not bound/);
  await ensureTraceChainReady(at(0n), chained);
});

test("a registry that predates chains still runs in legacy mode, but not chained", async () => {
  const old = { agent: MAKER, agentChainHead: async () => { throw new ChainUnsupportedError("C"); }, getSigningKeys: async () => [] };
  await ensureTraceChainReady(old, { mode: "legacy" });
  await assert.rejects(ensureTraceChainReady(old, chained), ChainUnsupportedError);
});

test("maker and trader keep separate chains", async () => {
  const reg = new FakeRegistry();
  const { ctx } = context();
  enqueue(ctx, MAKER, 1);
  enqueue(ctx, TRADER, 2);
  enqueue(ctx, MAKER, 3);
  await publishChain(ctx, reg.adapter(MAKER), chained);
  assert.equal(reg.chain(TRADER).length, 0);
  await publishChain(ctx, reg.adapter(TRADER), chained);
  assert.deepEqual(reg.chain(MAKER).map((t) => t.hash), [hash(1), hash(3)]);
  assert.deepEqual(reg.chain(TRADER), [{ seq: 1n, hash: hash(2) }]);
});

test("dry-run neither signs nor submits", async () => {
  const reg = new FakeRegistry();
  const { ctx, events } = context();
  enqueue(ctx, MAKER, 1);
  const noSign = { ...signer, signAttestation: async () => assert.fail("signed in dry-run") };
  await publishChain(ctx, reg.adapter(MAKER, "dry-run"), { mode: "chained", signer: noSign });
  assert.equal(reg.submissions, 0);
  assert.equal(statusOf(ctx, 1)?.status, "pending");
  assert.ok(events.includes("TRACE_CHAIN_DRY_RUN"));
});
