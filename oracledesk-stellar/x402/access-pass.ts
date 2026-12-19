/**
 * Time-boxed access passes and per-market bundles for the paid trace API
 * (#84, completed by #365).
 *
 * Claims are v2 JWT-style tokens signed with a Stellar `Keypair` (EdDSA,
 * RFC 8037 in JOSE). The **issuer** holds secret keys (`X402_PASS_KEYS`,
 * `kid:SECRET,…`); the **verifier** takes public keys only
 * (`X402_PASS_PUBLIC_KEYS`, `kid:G…`) — the v1 verifier's need for every
 * key's secret is gone, so read replicas never see signing material.
 * Claims bind `aud` (the server id), `net` (CAIP-2 network), `nbf` and an
 * optional per-bundle `uses` budget; `exp - iat` is capped by
 * `X402_PASS_MAX_DAYS`. Bundle money math lives in `quote.ts` as integer
 * stroops; the v1 float `bundlePrice` is removed.
 */
import { randomBytes } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { bundlePriceStroops } from "./quote.js";

export { bundlePriceStroops };

export interface PassClaims {
  v: 2;
  /** The pass holder's identity (the paying address). */
  sub: string;
  scope: `market:${string}` | `agent:${string}`;
  iat: number;
  nbf: number;
  exp: number;
  jti: string;
  kid: string;
  /** The issuing server id (`X402_SERVER_ID`). */
  aud: string;
  /** CAIP-2 network the pass was sold on, e.g. `stellar:testnet`. */
  net: string;
  kind: "pass" | "bundle";
  /** Present (and > 0) for bundles: distinct traces the pass may serve. */
  uses?: number;
}

export interface SigningKey {
  kid: string;
  secret: string;
  exp?: number;
}

/** Verification key: a *public* Stellar key (#365). */
export interface VerifyKey {
  kid: string;
  publicKey: string;
  exp?: number;
}

const SKEW_MS = 30_000;

export class PassIssuer {
  private keys: Map<string, SigningKey>;
  private activeKid: string;

  constructor(keysList: SigningKey[], private opts: { serverId: string; network: string; maxDays: number } = { serverId: "", network: "", maxDays: 30 }) {
    if (!opts.serverId) throw new Error("PassIssuer needs X402_SERVER_ID");
    this.keys = new Map(keysList.map((k) => [k.kid, k]));
    const active = keysList.find((k) => !k.exp || k.exp > Date.now());
    if (!active) throw new Error("No active signing key");
    this.activeKid = active.kid;
  }

  issue(claims: Omit<PassClaims, "v" | "iat" | "nbf" | "jti" | "kid" | "aud" | "net"> & { aud?: string; net?: string }): string {
    const key = this.keys.get(this.activeKid);
    if (!key) throw new Error("Active key not found");
    const now = Math.floor(Date.now() / 1000);
    const lifetime = claims.exp - now + 60;
    if (lifetime > this.opts.maxDays * 86_400) {
      throw new Error(`pass lifetime exceeds X402_PASS_MAX_DAYS=${this.opts.maxDays}`);
    }
    const fullClaims: PassClaims = {
      v: 2,
      ...claims,
      aud: claims.aud ?? this.opts.serverId,
      net: claims.net ?? this.opts.network,
      iat: now,
      nbf: now,
      jti: randomBytes(16).toString("hex"),
      kid: this.activeKid,
    };
    const header = { alg: "EdDSA", typ: "JWT", kid: this.activeKid };
    const headerB64 = Buffer.from(JSON.stringify(header)).toString("base64url");
    const claimsB64 = Buffer.from(JSON.stringify(fullClaims)).toString("base64url");
    const message = `${headerB64}.${claimsB64}`;
    const keypair = Keypair.fromSecret(key.secret);
    const sig = keypair.sign(Buffer.from(message));
    return `${message}.${Buffer.from(sig).toString("base64url")}`;
  }
}

export type PassError = Error & { code: string };

/** The issuer's key list from `X402_PASS_KEYS="kid:SECRET,…"`. */
function parseKeyList(raw: string | undefined, what: string): { kid: string; secret: string }[] {
  if (!raw) throw new Error(`${what} is required for access passes`);
  const out: { kid: string; secret: string }[] = [];
  for (const pair of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const idx = pair.indexOf(":");
    if (idx <= 0) throw new Error(`${what} entries must be kid:KEY pairs`);
    out.push({ kid: pair.slice(0, idx), secret: pair.slice(idx + 1) });
  }
  if (!out.length) throw new Error(`${what} needs at least one entry`);
  return out;
}

export function issuerKeysFromEnv(env: NodeJS.ProcessEnv): SigningKey[] {
  return parseKeyList(env.X402_PASS_KEYS, "X402_PASS_KEYS");
}

export function verifierKeysFromEnv(env: NodeJS.ProcessEnv): VerifyKey[] {
  return parseKeyList(env.X402_PASS_PUBLIC_KEYS, "X402_PASS_PUBLIC_KEYS").map((k) => ({
    kid: k.kid,
    publicKey: k.secret,
  }));
}

export class PassVerifier {
  private keys: Map<string, VerifyKey>;
  private opts: { serverId: string; network: string; maxDays: number };

  constructor(keysList: VerifyKey[], opts: { serverId: string; network: string; maxDays: number } = { serverId: "", network: "", maxDays: 30 }) {
    this.keys = new Map(keysList.map((k) => [k.kid, k]));
    this.opts = opts;
    if (!opts.serverId) throw new Error("PassVerifier needs X402_SERVER_ID");
  }

  /** Verifies with public keys only; returns the claims or a coded error. */
  verify(token: string, now: number = Date.now()): PassClaims | PassError {
    try {
      const parts = token.split(".");
      const [headerB64, claimsB64, sigB64] = parts;
      if (parts.length !== 3 || !headerB64 || !claimsB64 || !sigB64) {
        return passError("Invalid token format", "INVALID_FORMAT");
      }
      const header = JSON.parse(Buffer.from(headerB64, "base64url").toString()) as { alg?: string; kid?: string };
      const claims = JSON.parse(Buffer.from(claimsB64, "base64url").toString()) as PassClaims;
      const sig = Buffer.from(sigB64, "base64url");
      if (header.alg !== "EdDSA") return passError("Unsupported algorithm", "BAD_ALG");
      const kid = header.kid || claims.kid;
      const key = this.keys.get(kid);
      if (!key) return passError("Key not found", "UNKNOWN_KEY");
      const keypair = Keypair.fromPublicKey(key.publicKey);
      const message = `${headerB64}.${claimsB64}`;
      if (!keypair.verify(Buffer.from(message), sig)) return passError("Invalid signature", "BAD_SIGNATURE");
      if (claims.v !== 2) return passError("Unsupported token version", "BAD_VERSION");
      if (claims.aud !== this.opts.serverId) return passError("Wrong audience", "BAD_AUDIENCE");
      if (claims.net !== this.opts.network) return passError("Wrong network", "BAD_NETWORK");
      if (claims.exp * 1000 + SKEW_MS < now) return passError("Token expired", "EXPIRED");
      if ((claims.nbf ?? 0) * 1000 - SKEW_MS > now) return passError("Token not yet valid", "NOT_YET_VALID");
      if (claims.exp - claims.iat > this.opts.maxDays * 86_400) return passError("Lifetime exceeds the cap", "TOO_LONG");
      if (claims.kind === "bundle" && !(claims.uses && claims.uses > 0)) {
        return passError("Bundle pass without a use budget", "BAD_BUNDLE");
      }
      return claims;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      (error as PassError).code = "PARSE_ERROR";
      return error as PassError;
    }
  }
}

function passError(message: string, code: string): PassError {
  const err = new Error(message) as PassError;
  err.code = code;
  return err;
}

/**
 * Integer-stroops bundle price (#365): `min(count × unit, cap)`. The float
 * `bundlePrice` of v1 (parseFloat/toFixed) is gone; use
 * `bundlePriceStroops` and format with `stroopsToDecimal` at the edge only.
 */
export const PASS_CLAIMS_VERSION = 2;
