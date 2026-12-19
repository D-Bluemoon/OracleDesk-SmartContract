import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * `oracledesk-trace-enc-v1` envelope (#358).
 *
 * The on-chain `trace_hash` stays `sha256(plaintext)`. The envelope is
 * canonical JSON (sorted keys, no whitespace) so its raw CID commits to the
 * ciphertext. `traceHash` and `kid` are bound into AES-GCM as additional data:
 *
 *   AAD = "oracledesk-trace-enc-v1" ‖ traceHash ‖ kid   (UTF-8)
 *
 * so swapping either field in a stored envelope fails authentication.
 * Functions work on bytes, so the exact plaintext bytes survive a round trip.
 */

export const ENVELOPE_DOMAIN = "oracledesk-trace-enc-v1";
export const KEY_BYTES = 32;
export const IV_BYTES = 12;
export const TAG_BYTES = 16;
/** Matches agents' MAX_TRACE_BYTES (1 MiB); applied to the decoded ciphertext. */
export const MAX_CT_BYTES = 1024 * 1024;

const HASH_RE = /^[0-9a-f]{64}$/;
const KID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export interface EncryptedTraceEnvelope {
  v: 1;
  alg: "A256GCM";
  kid: string;
  traceHash: string;
  /** base64 */
  iv: string;
  /** base64 of ciphertext ‖ 16-byte GCM tag */
  ct: string;
}

export class TraceEnvelopeError extends Error {}

function normaliseHash(hash: string): string {
  const h = hash.toLowerCase().replace(/^0x/, "");
  if (!HASH_RE.test(h)) throw new TraceEnvelopeError("traceHash must be 32-byte hex");
  return h;
}

export function envelopeAad(traceHash: string, kid: string): Buffer {
  return Buffer.from(`${ENVELOPE_DOMAIN}${traceHash}${kid}`, "utf8");
}

/** Canonical bytes: keys in sorted order, no whitespace. */
export function serializeEnvelope(env: EncryptedTraceEnvelope): Uint8Array {
  const ordered = {
    alg: env.alg,
    ct: env.ct,
    iv: env.iv,
    kid: env.kid,
    traceHash: env.traceHash,
    v: env.v,
  };
  return new TextEncoder().encode(JSON.stringify(ordered));
}

/** True when the bytes parse as an envelope (as opposed to a plaintext trace). */
export function isEnvelope(bytes: Uint8Array): boolean {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return !!parsed && typeof parsed === "object" && "v" in parsed && "alg" in parsed && "ct" in parsed;
  } catch {
    return false;
  }
}

export function parseEnvelope(bytes: Uint8Array): EncryptedTraceEnvelope {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new TraceEnvelopeError("envelope is not JSON");
  }
  if (parsed?.v !== 1 || parsed?.alg !== "A256GCM") {
    throw new TraceEnvelopeError("unsupported envelope version or algorithm");
  }
  const { kid, traceHash, iv, ct } = parsed;
  if (typeof kid !== "string" || !KID_RE.test(kid)) throw new TraceEnvelopeError("invalid kid");
  if (typeof traceHash !== "string" || !HASH_RE.test(traceHash)) {
    throw new TraceEnvelopeError("invalid traceHash");
  }
  if (typeof iv !== "string" || Buffer.from(iv, "base64").length !== IV_BYTES) {
    throw new TraceEnvelopeError("iv must be 12 bytes");
  }
  if (typeof ct !== "string") throw new TraceEnvelopeError("invalid ct");
  // base64 decodes to 3/4 of its length; reject before allocating.
  if ((ct.length * 3) / 4 > MAX_CT_BYTES + TAG_BYTES + 3) {
    throw new TraceEnvelopeError("ciphertext too large");
  }
  return { v: 1, alg: "A256GCM", kid, traceHash, iv, ct };
}

export interface EncryptOptions {
  /** 32-byte data key; generated when omitted. */
  key?: Uint8Array;
  /** Key id bound into the AAD. */
  kid?: string;
  /** Test vectors only: fixed IV. Never pass in production. */
  iv?: Uint8Array;
}

export function encryptTrace(
  plaintext: Uint8Array,
  traceHash: string,
  opts: EncryptOptions = {},
): { envelopeBytes: Uint8Array; key: Uint8Array } {
  const hash = normaliseHash(traceHash);
  const actual = createHash("sha256").update(plaintext).digest("hex");
  if (actual !== hash) throw new TraceEnvelopeError("plaintext does not match traceHash");
  if (plaintext.length > MAX_CT_BYTES) throw new TraceEnvelopeError("plaintext too large");

  const kid = opts.kid ?? "k1";
  if (!KID_RE.test(kid)) throw new TraceEnvelopeError("invalid kid");
  const key = opts.key ?? new Uint8Array(randomBytes(KEY_BYTES));
  if (key.length !== KEY_BYTES) throw new TraceEnvelopeError("key must be 32 bytes");
  const iv = opts.iv ?? new Uint8Array(randomBytes(IV_BYTES));
  if (iv.length !== IV_BYTES) throw new TraceEnvelopeError("iv must be 12 bytes");

  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(envelopeAad(hash, kid));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const envelopeBytes = serializeEnvelope({
    v: 1,
    alg: "A256GCM",
    kid,
    traceHash: hash,
    iv: Buffer.from(iv).toString("base64"),
    ct: ct.toString("base64"),
  });
  return { envelopeBytes, key };
}

/**
 * Authenticates and decrypts an envelope, then checks the plaintext against
 * the on-chain `expectedTraceHash` (not only the hash inside the envelope).
 */
export function decryptTrace(
  envelopeBytes: Uint8Array,
  key: Uint8Array,
  expectedTraceHash: string,
): Uint8Array {
  const expected = normaliseHash(expectedTraceHash);
  const env = parseEnvelope(envelopeBytes);
  if (env.traceHash !== expected) throw new TraceEnvelopeError("envelope is for a different trace");
  if (key.length !== KEY_BYTES) throw new TraceEnvelopeError("key must be 32 bytes");

  const raw = Buffer.from(env.ct, "base64");
  if (raw.length < TAG_BYTES || raw.length - TAG_BYTES > MAX_CT_BYTES) {
    throw new TraceEnvelopeError("invalid ciphertext length");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "base64"));
  decipher.setAAD(envelopeAad(env.traceHash, env.kid));
  decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([decipher.update(raw.subarray(0, raw.length - TAG_BYTES)), decipher.final()]);
  } catch {
    throw new TraceEnvelopeError("envelope authentication failed");
  }
  if (createHash("sha256").update(plaintext).digest("hex") !== expected) {
    throw new TraceEnvelopeError("plaintext hash does not match trace_hash");
  }
  return new Uint8Array(plaintext);
}
