/**
 * Issue #535 — X-OracleDesk-Entitlement token verification for x402 trace routes.
 *
 * Verifies compact EdDSA JWS tokens issued by OracleDesk-Backend against a
 * cached JWKS. Applies the same rules as the Backend reference verifier, with
 * revocation read from the SharedStore and a per-jti delivery cap.
 */
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import type { SharedStore } from "./store.js";

// ── Types ────────────────────────────────────────────────────────────────────

export type EntitlementFailure =
  | "malformed"
  | "alg_not_allowed"
  | "unknown_kid"
  | "bad_signature"
  | "expired"
  | "not_yet_valid"
  | "wrong_issuer"
  | "wrong_audience"
  | "wrong_trace"
  | "no_onchain_trace"
  | "revoked"
  | "revocation_unavailable"
  | "uses_exhausted"
  | "jwks_unavailable";

export const ENTITLEMENT_FAILURES: readonly EntitlementFailure[] = [
  "malformed", "alg_not_allowed", "unknown_kid", "bad_signature", "expired",
  "not_yet_valid", "wrong_issuer", "wrong_audience", "wrong_trace",
  "no_onchain_trace", "revoked", "revocation_unavailable",
  "uses_exhausted", "jwks_unavailable",
];

interface EntitlementHeader {
  alg: string;
  kid: string;
  typ?: string;
}

interface EntitlementClaims {
  iss: string;
  aud: string | string[];
  sub: string;
  traceId: string;
  onChainTraceId: string | null;
  jti: string;
  iat: number;
  exp: number;
  nbf?: number;
}

interface JwkEntry {
  kty: string;
  crv: string;
  x: string;
  kid: string;
  alg?: string;
  use?: string;
}

interface JwksCache {
  keys: Map<string, JwkEntry>;
  fetchedAt: number;
}

export interface EntitlementConfig {
  jwksUrl: string;
  audience: string;
  issuer: string;
  jwksTtlMs: number;
  clockSkewSecs: number;
  maxUses: number;
  store: SharedStore;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

type CheckResult =
  | { ok: true; sub: string; jti: string; exp: number }
  | { ok: false; reason: EntitlementFailure };

// ── Verifier ─────────────────────────────────────────────────────────────────

const REFRESH_FLOOR_MS = 30_000;
const ALLOWED_ALG = "EdDSA";

function base64urlDecode(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

export class EntitlementVerifier {
  private cache: JwksCache | null = null;
  private inflight: Promise<JwksCache> | null = null;
  private lastAttemptAt = 0;

  constructor(private readonly c: EntitlementConfig) {}

  // ── JWKS ────────────────────────────────────────────────────────────────

  private async fetchJwks(): Promise<JwksCache> {
    const fetchFn = this.c.fetchImpl ?? fetch;
    const res = await fetchFn(this.c.jwksUrl);
    if (!res.ok) throw new Error(`JWKS fetch returned ${res.status}`);
    const body = (await res.json()) as { keys?: unknown[] };
    if (!Array.isArray(body.keys)) throw new Error("JWKS response missing keys array");

    const keys = new Map<string, JwkEntry>();
    for (const k of body.keys) {
      const jwk = k as JwkEntry;
      if (
        jwk.kty === "OKP" &&
        jwk.crv === "Ed25519" &&
        typeof jwk.x === "string" &&
        typeof jwk.kid === "string" &&
        (jwk.alg === undefined || jwk.alg === "EdDSA")
      ) {
        keys.set(jwk.kid, jwk);
      }
    }
    return { keys, fetchedAt: (this.c.now ?? Date.now)() };
  }

  private async getCache(): Promise<JwksCache | null> {
    const now = (this.c.now ?? Date.now)();
    if (this.cache && now - this.cache.fetchedAt < this.c.jwksTtlMs) {
      return this.cache;
    }
    if (this.inflight) return this.inflight.then((c) => c).catch(() => this.cache);
    this.inflight = this.fetchJwks()
      .then((c) => {
        this.cache = c;
        this.lastAttemptAt = now;
        return c;
      })
      .catch((err) => {
        // Keep last good set; never poison cache with bad response.
        this.lastAttemptAt = now;
        throw err;
      })
      .finally(() => {
        this.inflight = null;
      });
    try {
      return await this.inflight;
    } catch {
      return this.cache; // null on first failure
    }
  }

  private async lookupKey(kid: string): Promise<JwkEntry | undefined> {
    const cache = await this.getCache();
    if (cache?.keys.has(kid)) return cache.keys.get(kid);

    // One refresh if the last attempt was more than REFRESH_FLOOR_MS ago.
    const now = (this.c.now ?? Date.now)();
    if (now - this.lastAttemptAt < REFRESH_FLOOR_MS) {
      return undefined;
    }
    // Force a refresh by clearing TTL.
    if (this.cache) this.cache = { ...this.cache, fetchedAt: 0 };
    const refreshed = await this.getCache();
    return refreshed?.keys.get(kid);
  }

  // ── Main check ───────────────────────────────────────────────────────────

  async check(token: string, onChainTraceId: string): Promise<CheckResult> {
    const parts = token.split(".");
    if (parts.length !== 3) return { ok: false, reason: "malformed" };

    const [rawHeader, rawPayload, rawSig] = parts as [string, string, string];

    // 1. Parse header — check alg before any key lookup.
    let hdr: EntitlementHeader;
    try {
      hdr = JSON.parse(base64urlDecode(rawHeader).toString()) as EntitlementHeader;
    } catch {
      return { ok: false, reason: "malformed" };
    }
    if (hdr.alg !== ALLOWED_ALG) return { ok: false, reason: "alg_not_allowed" };
    if (!hdr.kid) return { ok: false, reason: "malformed" };

    // 2. Look up key.
    let jwk: JwkEntry | undefined;
    try {
      jwk = await this.lookupKey(hdr.kid);
    } catch {
      return { ok: false, reason: "jwks_unavailable" };
    }
    if (!jwk) {
      const cache = await this.getCache().catch(() => null);
      if (!cache) return { ok: false, reason: "jwks_unavailable" };
      return { ok: false, reason: "unknown_kid" };
    }

    // 3. Verify signature.
    const signingInput = Buffer.from(`${rawHeader}.${rawPayload}`);
    const sig = base64urlDecode(rawSig);
    let valid: boolean;
    try {
      const pubKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
      valid = cryptoVerify(null, signingInput, pubKey, sig);
    } catch {
      return { ok: false, reason: "bad_signature" };
    }
    if (!valid) return { ok: false, reason: "bad_signature" };

    // 4. Parse claims.
    let claims: EntitlementClaims;
    try {
      claims = JSON.parse(base64urlDecode(rawPayload).toString()) as EntitlementClaims;
    } catch {
      return { ok: false, reason: "malformed" };
    }

    // 5. Time checks.
    const now = Math.floor((this.c.now ?? Date.now)() / 1000);
    const skew = this.c.clockSkewSecs;
    if (typeof claims.exp !== "number" || now > claims.exp + skew) {
      return { ok: false, reason: "expired" };
    }
    if (claims.nbf !== undefined && now < claims.nbf - skew) {
      return { ok: false, reason: "not_yet_valid" };
    }

    // 6. iss / aud.
    if (claims.iss !== this.c.issuer) return { ok: false, reason: "wrong_issuer" };
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.c.audience)) return { ok: false, reason: "wrong_audience" };

    // 7. onChainTraceId must match route's trace id.
    if (claims.onChainTraceId === null || claims.onChainTraceId === undefined) {
      return { ok: false, reason: "no_onchain_trace" };
    }
    if (claims.onChainTraceId !== onChainTraceId) {
      return { ok: false, reason: "wrong_trace" };
    }

    // 8. Revocation check — fail closed.
    try {
      const revoked = await this.c.store.get(`entitlement:revoked:${claims.jti}`);
      if (revoked !== undefined) return { ok: false, reason: "revoked" };
    } catch {
      return { ok: false, reason: "revocation_unavailable" };
    }

    // 9. Per-jti delivery cap.
    const ttlMs = (claims.exp - now) * 1000;
    let uses: number;
    try {
      uses = await this.c.store.incr(`x402:entitlement:uses:${claims.jti}`, 1, ttlMs > 0 ? ttlMs : 1000);
    } catch {
      return { ok: false, reason: "revocation_unavailable" };
    }
    if (uses > this.c.maxUses) return { ok: false, reason: "uses_exhausted" };

    return { ok: true, sub: claims.sub, jti: claims.jti, exp: claims.exp };
  }
}
