import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { signTraceAttestation } from "../core/signing.js";
import type { ChainEntryRead } from "../stellar/adapter.js";
import { auditChain, loadTraceRepository, validationClass } from "./audit.js";

test("validation class follows the registry verdict (#322)", () => {
  assert.equal(validationClass({ tag: "Valid" }), "ok");
  assert.equal(validationClass({ tag: "Late" }), "late");
  assert.equal(validationClass(undefined), "legacy-unchecked");
});

test("loadTraceRepository requires a reasoning_registry deployment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-"));
  const file = join(dir, "deployments.json");
  writeFileSync(file, JSON.stringify({ contracts: {} }));
  const prev = process.env.DEPLOYMENTS_FILE;
  process.env.DEPLOYMENTS_FILE = file;
  try {
    await assert.rejects(loadTraceRepository(), /reasoning_registry/);
  } finally {
    if (prev === undefined) delete process.env.DEPLOYMENTS_FILE;
    else process.env.DEPLOYMENTS_FILE = prev;
  }
});

/** An agent's signed chain of `n` traces, with `tamper` applied to the reads. */
function chainReader(n: number, tamper: (entries: ChainEntryRead[]) => void = () => {}) {
  const key = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
  const agent = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey();
  const registryId = StrKey.encodeContract(Buffer.alloc(32, 1));
  const networkPassphrase = "Test SDF Network ; September 2015";
  const entries = Array.from({ length: n }, (_, i): ChainEntryRead => {
    const ctx = { networkPassphrase, registryId, agent, marketId: BigInt(i), action: { tag: "Buy", values: undefined } as const, traceHash: Buffer.alloc(32, i + 1) };
    const { publicKey, signature } = signTraceAttestation(key, ctx);
    return {
      traceId: BigInt(i),
      seq: BigInt(i + 1),
      marketId: ctx.marketId,
      action: ctx.action,
      traceHash: ctx.traceHash,
      prevTraceHash: Buffer.alloc(32, i),
      signature: { publicKey: Buffer.from(publicKey), signature: Buffer.from(signature) },
    };
  });
  const headHash = Buffer.alloc(32, n);
  tamper(entries);
  return {
    agent,
    registry: {
      registryId,
      networkPassphrase,
      agentChainHead: async () => ({ seq: BigInt(n), headHash }),
      chainEntryAt: async (_agent: string, seq: bigint) => entries[Number(seq) - 1]!,
    },
  };
}

test("audit chain accepts an intact signed chain and an empty one (#349)", async () => {
  for (const n of [0, 3]) {
    const { agent, registry } = chainReader(n);
    const report = await auditChain(registry, agent);
    assert.equal(report.ok, true);
    assert.equal(report.headSeq, BigInt(n));
  }
});

test("audit chain reports broken links, foreign signatures and unsigned traces (#349)", async () => {
  const audit = (tamper: (e: ChainEntryRead[]) => void) => {
    const { agent, registry } = chainReader(3, tamper);
    return auditChain(registry, agent);
  };
  const relinked = await audit((e) => void (e[1]!.prevTraceHash = Buffer.alloc(32, 0xff)));
  assert.deepEqual(relinked.links, { ok: false, reason: "broken-link", atSeq: 2n });
  const swapped = await audit((e) => void (e[2]!.traceHash = Buffer.alloc(32, 0xff)));
  assert.deepEqual(swapped.links, { ok: false, reason: "head-mismatch", atSeq: 3n });
  const genesis = await audit((e) => void (e[0]!.prevTraceHash = undefined));
  assert.deepEqual(genesis.links, { ok: false, reason: "bad-genesis", atSeq: 1n });
  const forged = await audit((e) => void (e[1]!.marketId = 99n));
  assert.deepEqual([forged.links.ok, forged.badSignatures, forged.ok], [true, [2n], false]);
  const unsigned = await audit((e) => void (e[0]!.signature = undefined));
  assert.deepEqual([unsigned.unsigned, unsigned.ok], [[1n], false]);
});
