import assert from "node:assert/strict";
import test from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { buildKeyBindMessage, buildTraceAttestationMessage, verifyTraceAttestation, type TraceAttestationContext } from "../../core/signing.js";
import { localTraceSigner, remoteTraceSigner, TraceMessageRejected } from "./trace-signer.js";

const kp = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
const contractId = StrKey.encodeContract(Buffer.alloc(32, 1));
const ctx: TraceAttestationContext = {
  networkPassphrase: "Test SDF Network ; September 2015",
  registryId: contractId,
  agent: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey(),
  marketId: 7n,
  action: "buy",
  traceHash: Buffer.alloc(32, 9),
};

test("local signer signs attestation", async () => {
  const signer = localTraceSigner(kp.secret());
  for (const c of [ctx, { ...ctx, agent: contractId }, { ...ctx, action: "other:dispute" as never }]) {
    const sig = await signer.signAttestation(buildTraceAttestationMessage(c));
    assert.ok(verifyTraceAttestation(signer.publicKey, sig, c));
  }
});

test("rejects non-trace domain", async () => {
  const msg = Buffer.from(buildTraceAttestationMessage(ctx));
  const refused: Record<string, Buffer> = {
    "transaction hash": Buffer.alloc(32, 1),
    "key binding": Buffer.from(buildKeyBindMessage({ ...ctx, publicKey: kp.rawPublicKey() })),
    "domain tag only": msg.subarray(0, 19),
    "truncated": msg.subarray(0, msg.length - 1),
    "trailing byte": Buffer.concat([msg, Buffer.alloc(1)]),
    "unknown action tag": Buffer.concat([msg.subarray(0, msg.length - 33), Buffer.from([9]), msg.subarray(msg.length - 32)]),
  };
  let calls = 0;
  const remote = remoteTraceSigner({ url: "http://signer", publicKey: kp.publicKey(), transport: async () => (calls++, { signature: "" }) });
  for (const [name, bad] of Object.entries(refused)) {
    await assert.rejects(localTraceSigner(kp.secret()).signAttestation(bad), TraceMessageRejected, name);
    await assert.rejects(remote.signAttestation(bad), TraceMessageRejected, name);
  }
  assert.equal(calls, 0, "a refused message never reaches the remote signer");
});

test("remote signer response verified", async () => {
  const signer = remoteTraceSigner({
    url: "http://signer",
    publicKey: kp.rawPublicKey().toString("hex"),
    transport: async (url, body) => {
      assert.equal(url, "http://signer");
      return { signature: kp.sign(Buffer.from(body.message, "hex")).toString("hex") };
    },
  });
  const sig = await signer.signAttestation(buildTraceAttestationMessage(ctx));
  assert.ok(verifyTraceAttestation(signer.publicKey, sig, ctx));
});

test("bad remote signature rejected", async () => {
  const other = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 10));
  const msg = buildTraceAttestationMessage(ctx);
  for (const signature of ["", "zz", other.sign(Buffer.from(msg)).toString("hex")]) {
    const signer = remoteTraceSigner({ url: "http://signer", publicKey: kp.publicKey(), transport: async () => ({ signature }) });
    await assert.rejects(signer.signAttestation(msg), /invalid signature/);
  }
});
