/**
 * Signed, deterministic quotes for x402 paid products (#365).
 *
 * The x402 v2 SDK evaluates `accepts[].price` per request — both the unpaid
 * challenge and the paid retry call it — so a price change in between must
 * not invalidate the payment a client already prepared. Every price is
 * therefore quoted as a signed token: the challenge carries it in
 * `accepts[].extra.quote`, the client signs over it, and the paid retry
 * replays the quoted stroops while the quote is unexpired. All money here is
 * integer stroops; decimal strings exist only at the HTTP edge.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export const STROOPS_PER_UNIT = 10_000_000n;

export interface Quote {
  product: "trace" | "pass" | "bundle";
  subject: string;
  network: string;
  stroops: bigint;
  tier: string;
  validUntil: number;
  qid: string;
}

const canonicalQuote = (q: Quote): string =>
  JSON.stringify([q.product, q.subject, q.network, q.stroops.toString(), q.tier, q.validUntil, q.qid]);

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/** HMAC-SHA256 over the canonical quote; the key is `X402_QUOTE_KEY` (32 bytes, base64). */
export function signQuote(q: Quote, key: Uint8Array): string {
  const mac = createHmac("sha256", key).update(canonicalQuote(q)).digest();
  return `${b64url(canonicalQuote(q))}.${b64url(mac)}`;
}

/** Verifies a quote token: intact signature, unexpired, exact field match on `expect`. */
export function verifyQuote(
  token: string,
  key: Uint8Array,
  now: number,
  expect?: Partial<Pick<Quote, "product" | "subject" | "network">>,
): Quote | undefined {
  const parts = token.split(".");
  if (parts.length !== 2) return undefined;
  let payload: string[];
  let q: Quote;
  try {
    payload = JSON.parse(Buffer.from(parts[0], "base64url").toString()) as unknown as string[];
    const [product, subject, network, stroops, tier, validUntil, qid] = payload;
    q = {
      product: product as Quote["product"],
      subject: String(subject),
      network: String(network),
      stroops: BigInt(stroops),
      tier: String(tier),
      validUntil: Number(validUntil),
      qid: String(qid),
    };
  } catch {
    return undefined;
  }
  const mac = createHmac("sha256", key).update(Buffer.from(parts[0], "base64url").toString()).digest();
  const given = Buffer.from(parts[1], "base64url");
  if (given.length !== mac.length || !timingSafeEqual(given, mac)) return undefined;
  if (q.validUntil * 1000 <= now) return undefined;
  if (expect?.product !== undefined && expect.product !== q.product) return undefined;
  if (expect?.subject !== undefined && expect.subject !== q.subject) return undefined;
  if (expect?.network !== undefined && expect.network !== q.network) return undefined;
  return q;
}

export function newQuoteId(): string {
  return randomUUID();
}

/**
 * Integer bundle pricing (#365): `min(count × unit, cap)` in stroops, with
 * the count charged for at most `cap` units. Replaces the float-based
 * `bundlePrice` (parseFloat/toFixed) that could round money.
 */
export function bundlePriceStroops(count: bigint, unit: bigint, cap: bigint): bigint {
  if (count <= 0n || unit < 0n) return 0n;
  const full = count * unit;
  return cap > 0n && full > cap ? cap : full;
}

/** Stroops → decimal USDC string (7 decimals), edge formatting only. */
export function stroopsToDecimal(stroops: bigint): string {
  const str = stroops.toString().padStart(8, "0");
  const integer = str.slice(0, -7) || "0";
  const trimmed = str.slice(-7).replace(/0+$/, "");
  return trimmed ? `${integer}.${trimmed}` : integer;
}

/** Decimal USDC string → stroops, truncated; rejects non-numeric input. */
export function decimalToStroops(decimal: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,7})?)?$/.exec(decimal.trim());
  if (!m) throw new Error(`invalid decimal amount: ${decimal}`);
  const whole = BigInt(m[1]);
  const frac = (m[2] ?? "").padEnd(7, "0");
  return whole * STROOPS_PER_UNIT + BigInt(frac === "" ? "0" : frac);
}

/** Loads and validates `X402_QUOTE_KEY` (base64, 32 bytes). */
export function quoteKeyFromEnv(env: NodeJS.ProcessEnv): Uint8Array {
  const raw = env.X402_QUOTE_KEY;
  if (!raw) throw new Error("X402_QUOTE_KEY (32 bytes, base64) is required for signed quotes");
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("X402_QUOTE_KEY must decode to 32 bytes");
  return new Uint8Array(key);
}

/** Quote lifetime in seconds; at least the x402 payment timeout so a prepared payment never sees an expired quote. */
export function quoteTtlSecsFromEnv(env: NodeJS.ProcessEnv, maxTimeoutSeconds: number): number {
  const raw = Number(env.X402_QUOTE_TTL_SECS ?? maxTimeoutSeconds);
  if (!Number.isSafeInteger(raw) || raw <= 0) throw new Error("X402_QUOTE_TTL_SECS must be a positive integer");
  return Math.max(raw, maxTimeoutSeconds);
}
