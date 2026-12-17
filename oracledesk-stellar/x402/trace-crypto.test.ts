import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  decryptTrace,
  encryptTrace,
  isEnvelope,
  parseEnvelope,
  serializeEnvelope,
  TraceEnvelopeError,
} from "./trace-crypto.js";

const plaintext = new TextEncoder().encode('{"action":"buy","confidence":0.72,"marketId":7}');
const traceHash = createHash("sha256").update(plaintext).digest("hex");

function mutate(envelopeBytes: Uint8Array, change: (env: Record<string, unknown>) => void): Uint8Array {
  const env = JSON.parse(new TextDecoder().decode(envelopeBytes));
  change(env);
  return new TextEncoder().encode(JSON.stringify(env));
}

test("round trip returns the exact plaintext bytes", () => {
  const { envelopeBytes, key } = encryptTrace(plaintext, traceHash);
  assert.equal(isEnvelope(envelopeBytes), true);
  assert.equal(isEnvelope(plaintext), false);
  assert.deepEqual(decryptTrace(envelopeBytes, key, traceHash), plaintext);
});

test("envelope bytes are canonical (sorted keys, no whitespace)", () => {
  const { envelopeBytes } = encryptTrace(plaintext, traceHash);
  const text = new TextDecoder().decode(envelopeBytes);
  assert.deepEqual(Object.keys(JSON.parse(text)), ["alg", "ct", "iv", "kid", "traceHash", "v"]);
  assert.equal(text.includes(" "), false);
  assert.deepEqual(serializeEnvelope(parseEnvelope(envelopeBytes)), envelopeBytes);
});

test("traceHash and kid are bound as AAD", () => {
  const { envelopeBytes, key } = encryptTrace(plaintext, traceHash, { kid: "k1" });
  const otherHash = "ab".repeat(32);
  const swappedHash = mutate(envelopeBytes, (env) => (env.traceHash = otherHash));
  assert.throws(() => decryptTrace(swappedHash, key, otherHash), /authentication failed/);
  const swappedKid = mutate(envelopeBytes, (env) => (env.kid = "k2"));
  assert.throws(() => decryptTrace(swappedKid, key, traceHash), /authentication failed/);
});

test("rejects an envelope for a different on-chain hash, a wrong key and tampered ciphertext", () => {
  const { envelopeBytes, key } = encryptTrace(plaintext, traceHash);
  assert.throws(() => decryptTrace(envelopeBytes, key, "cd".repeat(32)), /different trace/);
  assert.throws(() => decryptTrace(envelopeBytes, new Uint8Array(32), traceHash), /authentication failed/);
  const tampered = mutate(envelopeBytes, (env) => {
    const ct = Buffer.from(String(env.ct), "base64");
    ct[0] ^= 1;
    env.ct = ct.toString("base64");
  });
  assert.throws(() => decryptTrace(tampered, key, traceHash), /authentication failed/);
});

test("rejects bad IV length, unknown version or algorithm, and a plaintext that does not match", () => {
  const { envelopeBytes, key } = encryptTrace(plaintext, traceHash);
  const shortIv = mutate(envelopeBytes, (env) => (env.iv = Buffer.alloc(8).toString("base64")));
  assert.throws(() => decryptTrace(shortIv, key, traceHash), /iv must be 12 bytes/);
  assert.throws(() => decryptTrace(mutate(envelopeBytes, (env) => (env.v = 2)), key, traceHash), TraceEnvelopeError);
  assert.throws(() => decryptTrace(mutate(envelopeBytes, (env) => (env.alg = "A128GCM")), key, traceHash), TraceEnvelopeError);
  assert.throws(() => encryptTrace(plaintext, "ab".repeat(32)), /does not match/);
  assert.throws(() => encryptTrace(plaintext, traceHash, { iv: new Uint8Array(16) }), /iv must be 12 bytes/);
});

test("matches docs/vectors/trace-envelope-v1.json", () => {
  const vectors = JSON.parse(
    readFileSync(new URL("../docs/vectors/trace-envelope-v1.json", import.meta.url), "utf8"),
  ) as { cases: { name: string; plaintext: string; key: string; iv: string; kid: string; traceHash: string; envelope: string }[] };
  assert.ok(vectors.cases.length > 0);
  for (const v of vectors.cases) {
    const pt = Buffer.from(v.plaintext, "utf8");
    assert.equal(createHash("sha256").update(pt).digest("hex"), v.traceHash, v.name);
    const { envelopeBytes } = encryptTrace(pt, v.traceHash, {
      key: Buffer.from(v.key, "hex"),
      iv: Buffer.from(v.iv, "hex"),
      kid: v.kid,
    });
    assert.equal(new TextDecoder().decode(envelopeBytes), v.envelope, v.name);
    assert.deepEqual(
      Buffer.from(decryptTrace(Buffer.from(v.envelope, "utf8"), Buffer.from(v.key, "hex"), v.traceHash)),
      pt,
      v.name,
    );
  }
});

test("vectors decrypt with WebCrypto using the documented AAD layout", async () => {
  const vectors = JSON.parse(
    readFileSync(new URL("../docs/vectors/trace-envelope-v1.json", import.meta.url), "utf8"),
  ) as { cases: { plaintext: string; key: string; kid: string; traceHash: string; envelope: string }[] };
  for (const v of vectors.cases) {
    const env = JSON.parse(v.envelope);
    const cryptoKey = await crypto.subtle.importKey("raw", Buffer.from(v.key, "hex"), "AES-GCM", false, ["decrypt"]);
    const pt = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: Buffer.from(env.iv, "base64"),
        additionalData: new TextEncoder().encode(`oracledesk-trace-enc-v1${v.traceHash}${v.kid}`),
      },
      cryptoKey,
      Buffer.from(env.ct, "base64"),
    );
    assert.equal(new TextDecoder().decode(pt), v.plaintext);
  }
});
