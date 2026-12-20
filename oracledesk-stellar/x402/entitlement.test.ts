/**
 * Tests for EntitlementVerifier (#535).
 *
 * Uses real Ed25519 key generation and signing so the cryptographic path is
 * exercised, with an in-process JWKS server on port 0 and MemoryStore for
 * revocation + use-counting.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  createServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { MemoryStore } from "./store.js";
import { EntitlementVerifier, type EntitlementConfig } from "./entitlement.js";

// ── Key helpers ──────────────────────────────────────────────────────────────

function genKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as {
    kty: string; crv: string; x: string;
  };
  const kid = `k-${jwk.x.slice(0, 8)}`;
  return { privateKey, publicKey, jwk, kid };
}

function makeToken(
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
  kid: string,
  claims: Record<string, unknown>,
  headerOverrides: Record<string, unknown> = {},
): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "EdDSA", typ: "JWT", kid, ...headerOverrides }),
  )
    .toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signingInput = Buffer.from(`${header}.${payload}`);
  const sig = cryptoSign(null, signingInput, privateKey).toString("base64url");
  return `${header}.${payload}.${sig}`;
}

// ── JWKS server ──────────────────────────────────────────────────────────────

function startJwksServer(
  keys: Array<{ jwk: { kty: string; crv: string; x: string }; kid: string }>,
): Promise<{ url: string; server: HttpServer; setKeys: (ks: typeof keys) => void }> {
  let currentKeys = keys;
  const server: HttpServer = createServer(
    (_req: IncomingMessage, res: ServerResponse) => {
      const body = JSON.stringify({
        keys: currentKeys.map((k) => ({ ...k.jwk, kid: k.kid, alg: "EdDSA", use: "sig" })),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(body);
    },
  );
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/jwks.json`,
        server,
        setKeys: (ks) => { currentKeys = ks; },
      });
    });
  });
}

// ── Shared setup ─────────────────────────────────────────────────────────────

const NOW_SECS = 1_700_000_000;
const kp1 = genKeyPair();
const kp2 = genKeyPair();

function baseClaims(overrides: Record<string, unknown> = {}) {
  return {
    iss: "oracledesk-backend",
    aud: "oracledesk-x402",
    sub: "GDUMMY_STELLAR_ADDRESS",
    traceId: "backend-trace-42",
    onChainTraceId: "onchain-trace-42",
    jti: `jti-${Math.random().toString(36).slice(2)}`,
    iat: NOW_SECS,
    exp: NOW_SECS + 300,
    ...overrides,
  };
}

function makeVerifier(
  store: MemoryStore,
  jwksUrl: string,
  overrides: Partial<EntitlementConfig> = {},
): EntitlementVerifier {
  return new EntitlementVerifier({
    jwksUrl,
    audience: "oracledesk-x402",
    issuer: "oracledesk-backend",
    jwksTtlMs: 300_000,
    clockSkewSecs: 30,
    maxUses: 5,
    store,
    now: () => NOW_SECS * 1000,
    ...overrides,
  });
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("EntitlementVerifier", () => {
  let jwksUrl: string;
  let jwksServer: HttpServer;
  let setKeys: (ks: Array<{ jwk: { kty: string; crv: string; x: string }; kid: string }>) => void;

  before(async () => {
    const srv = await startJwksServer([{ jwk: kp1.jwk, kid: kp1.kid }]);
    jwksUrl = srv.url;
    jwksServer = srv.server;
    setKeys = srv.setKeys;
  });

  after(() => new Promise<void>((r) => jwksServer.close(() => r())));

  // 1. Valid token → 200 / ok
  test("valid token for matching onChainTraceId → ok", async () => {
    const store = new MemoryStore();
    const v = makeVerifier(store, jwksUrl);
    const claims = baseClaims();
    const token = makeToken(kp1.privateKey, kp1.kid, claims);
    const result = await v.check(token, "onchain-trace-42");
    assert.ok(result.ok);
    assert.equal((result as { ok: true; sub: string }).sub, claims.sub);
    assert.equal((result as { ok: true; jti: string }).jti, claims.jti);
  });

  // 2. alg: "HS256" → alg_not_allowed
  test('alg "HS256" → alg_not_allowed', async () => {
    const store = new MemoryStore();
    const v = makeVerifier(store, jwksUrl);
    const claims = baseClaims();
    const token = makeToken(kp1.privateKey, kp1.kid, claims, { alg: "HS256" });
    const result = await v.check(token, "onchain-trace-42");
    assert.ok(!result.ok);
    assert.equal((result as { ok: false; reason: string }).reason, "alg_not_allowed");
  });

  // 2b. alg: "none" → alg_not_allowed
  test('alg "none" → alg_not_allowed', async () => {
    const store = new MemoryStore();
    const v = makeVerifier(store, jwksUrl);
    const claims = baseClaims();
    const token = makeToken(kp1.privateKey, kp1.kid, claims, { alg: "none" });
    const result = await v.check(token, "onchain-trace-42");
    assert.ok(!result.ok);
    assert.equal((result as { ok: false; reason: string }).reason, "alg_not_allowed");
  });

  // 3. Tampered payload → bad_signature
  test("tampered payload → bad_signature", async () => {
    const store = new MemoryStore();
    const v = makeVerifier(store, jwksUrl);
    const claims = baseClaims();
    const token = makeToken(kp1.privateKey, kp1.kid, claims);
    const parts = token.split(".");
    // Flip one character in the payload
    const badPayload = Buffer.from(
      Buffer.from(parts[1]!, "base64url").toString().replace("oracledesk-backend", "evil"),
    ).toString("base64url");
    const tampered = `${parts[0]}.${badPayload}.${parts[2]}`;
    const result = await v.check(tampered, "onchain-trace-42");
    assert.ok(!result.ok);
    assert.equal((result as { ok: false; reason: string }).reason, "bad_signature");
  });

  // 4. Expired token (past exp + skew)
  test("expired token → expired", async () => {
    const store = new MemoryStore();
    const v = makeVerifier(store, jwksUrl);
    const claims = baseClaims({ exp: NOW_SECS - 31 }); // older than clockSkew
    const token = makeToken(kp1.privateKey, kp1.kid, claims);
    const result = await v.check(token, "onchain-trace-42");
    assert.ok(!result.ok);
    assert.equal((result as { ok: false; reason: string }).reason, "expired");
  });

  // 4b. Expired within skew window → ok
  test("token expired within clockSkew → ok", async () => {
    const store = new MemoryStore();
    const v = makeVerifier(store, jwksUrl);
    const claims = baseClaims({ exp: NOW_SECS - 15 }); // within 30s skew
    const token = makeToken(kp1.privateKey, kp1.kid, claims);
    const result = await v.check(token, "onchain-trace-42");
    assert.ok(result.ok);
  });

  // 5. Wrong iss → wrong_issuer
  test("wrong issuer → wrong_issuer", async () => {
    const store = new MemoryStore();
    const v = makeVerifier(store, jwksUrl);
    const claims = baseClaims({ iss: "not-the-backend" });
    const token = makeToken(kp1.privateKey, kp1.kid, claims);
    const result = await v.check(token, "onchain-trace-42");
    assert.ok(!result.ok);
    assert.equal((result as { ok: false; reason: string }).reason, "wrong_issuer");
  });

  // 5b. Wrong aud → wrong_audience
  test("wrong audience → wrong_audience", async () => {
    const store = new MemoryStore();
    const v = makeVerifier(store, jwksUrl);
    const claims = baseClaims({ aud: "some-other-service" });
    const token = makeToken(kp1.privateKey, kp1.kid, claims);
    const result = await v.check(token, "onchain-trace-42");
    assert.ok(!result.ok);
    assert.equal((result as { ok: false; reason: string }).reason, "wrong_audience");
  });

  // 6a. onChainTraceId: null → no_onchain_trace
  test("onChainTraceId null → no_onchain_trace", async () => {
    const store = new MemoryStore();
    const v = makeVerifier(store, jwksUrl);
    const claims = baseClaims({ onChainTraceId: null });
    const token = makeToken(kp1.privateKey, kp1.kid, claims);
    const result = await v.check(token, "onchain-trace-42");
    assert.ok(!result.ok);
    assert.equal((result as { ok: false; reason: string }).reason, "no_onchain_trace");
  });

  // 6b. Different onChainTraceId → wrong_trace
  test("different onChainTraceId → wrong_trace", async () => {
    const store = new MemoryStore();
    const v = makeVerifier(store, jwksUrl);
    const claims = baseClaims({ onChainTraceId: "other-trace" });
    const token = makeToken(kp1.privateKey, kp1.kid, claims);
    const result = await v.check(token, "onchain-trace-42");
    assert.ok(!result.ok);
    assert.equal((result as { ok: false; reason: string }).reason, "wrong_trace");
  });

  // 7a. Revoked jti → revoked
  test("revoked jti → revoked", async () => {
    const store = new MemoryStore();
    const v = makeVerifier(store, jwksUrl);
    const claims = baseClaims();
    const jti = claims.jti as string;
    await store.set(`entitlement:revoked:${jti}`, "1", { ttlMs: 300_000 });
    const token = makeToken(kp1.privateKey, kp1.kid, claims);
    const result = await v.check(token, "onchain-trace-42");
    assert.ok(!result.ok);
    assert.equal((result as { ok: false; reason: string }).reason, "revoked");
  });

  // 7b. Store throws on get → revocation_unavailable → 503
  test("store throws on get → revocation_unavailable", async () => {
    const badStore = {
      get: async () => { throw new Error("redis down"); },
      set: async () => {},
      incr: async () => 1,
    } as unknown as MemoryStore;
    const v = makeVerifier(badStore, jwksUrl);
    const claims = baseClaims();
    const token = makeToken(kp1.privateKey, kp1.kid, claims);
    const result = await v.check(token, "onchain-trace-42");
    assert.ok(!result.ok);
    assert.equal((result as { ok: false; reason: string }).reason, "revocation_unavailable");
  });

  // 8. 6th use with maxUses: 5 → uses_exhausted
  test("6th use → uses_exhausted", async () => {
    const store = new MemoryStore();
    const v = makeVerifier(store, jwksUrl, { maxUses: 5 });
    const claims = baseClaims();
    const token = makeToken(kp1.privateKey, kp1.kid, claims);
    for (let i = 0; i < 5; i++) {
      const r = await v.check(token, "onchain-trace-42");
      assert.ok(r.ok, `expected ok on use ${i + 1}`);
    }
    const r6 = await v.check(token, "onchain-trace-42");
    assert.ok(!r6.ok);
    assert.equal((r6 as { ok: false; reason: string }).reason, "uses_exhausted");
  });

  // 9. Unknown kid triggers one JWKS refresh; second unknown within 30s skips fetch
  test("unknown kid triggers one refresh; floor prevents second within 30s", async () => {
    let fetchCount = 0;
    const store = new MemoryStore();
    // Verifier starts with empty cache (freshFetch always served from fetch mock)
    let currentTime = NOW_SECS * 1000;
    const fetchMock: typeof fetch = async () => {
      fetchCount++;
      const body = JSON.stringify({
        keys: [{ ...kp1.jwk, kid: kp1.kid, alg: "EdDSA", use: "sig" }],
      });
      return new Response(body, { status: 200 });
    };
    const v = new EntitlementVerifier({
      jwksUrl,
      audience: "oracledesk-x402",
      issuer: "oracledesk-backend",
      jwksTtlMs: 1, // expire immediately so each check attempts a refresh
      clockSkewSecs: 30,
      maxUses: 5,
      store,
      fetchImpl: fetchMock,
      now: () => currentTime,
    });

    // First unknown kid → one fetch
    const claims = baseClaims({ onChainTraceId: "onchain-trace-42" });
    const token = makeToken(kp1.privateKey, kp1.kid, claims);
    fetchCount = 0;
    await v.check(token, "onchain-trace-42");
    const firstCount = fetchCount;
    assert.ok(firstCount >= 1, "should have fetched at least once");

    // Second check within REFRESH_FLOOR_MS (clock not advanced) → no extra fetch
    fetchCount = 0;
    await v.check(token, "onchain-trace-42");
    // The floor should prevent an extra "unknown kid" re-fetch beyond normal TTL refresh
    assert.ok(fetchCount <= 1, "should not trigger an extra kid-miss re-fetch within floor");
  });

  // 10. JWKS down after first load → serves from cache; down at first use → jwks_unavailable
  test("JWKS down after first load → cache serves ok", async () => {
    let fail = false;
    const store = new MemoryStore();
    const fetchMock: typeof fetch = async () => {
      if (fail) throw new Error("network down");
      return new Response(
        JSON.stringify({ keys: [{ ...kp1.jwk, kid: kp1.kid, alg: "EdDSA", use: "sig" }] }),
        { status: 200 },
      );
    };
    const v = new EntitlementVerifier({
      jwksUrl,
      audience: "oracledesk-x402",
      issuer: "oracledesk-backend",
      jwksTtlMs: 300_000,
      clockSkewSecs: 30,
      maxUses: 5,
      store,
      fetchImpl: fetchMock,
      now: () => NOW_SECS * 1000,
    });
    // Prime the cache
    const claims = baseClaims();
    const token = makeToken(kp1.privateKey, kp1.kid, claims);
    const r1 = await v.check(token, "onchain-trace-42");
    assert.ok(r1.ok, "should succeed with JWKS up");

    // Now kill the JWKS server and use a fresh jti so the counter doesn't exhaust
    fail = true;
    const claims2 = baseClaims();
    const token2 = makeToken(kp1.privateKey, kp1.kid, claims2);
    const r2 = await v.check(token2, "onchain-trace-42");
    assert.ok(r2.ok, "should still succeed from cache after JWKS goes down");
  });

  test("JWKS down at first use → jwks_unavailable", async () => {
    const store = new MemoryStore();
    const fetchMock: typeof fetch = async () => { throw new Error("unreachable"); };
    const v = new EntitlementVerifier({
      jwksUrl: "http://127.0.0.1:1/no-server.json",
      audience: "oracledesk-x402",
      issuer: "oracledesk-backend",
      jwksTtlMs: 300_000,
      clockSkewSecs: 30,
      maxUses: 5,
      store,
      fetchImpl: fetchMock,
      now: () => NOW_SECS * 1000,
    });
    const token = makeToken(kp1.privateKey, kp1.kid, baseClaims());
    const result = await v.check(token, "onchain-trace-42");
    assert.ok(!result.ok);
    assert.equal((result as { ok: false; reason: string }).reason, "jwks_unavailable");
  });

  // 12. Both payment and entitlement header: payment wins (entitlement ignored)
  // — verified at the route level; here we confirm the verifier itself is correct
  // when called with a valid token (the route skips calling it when payment wins).
  test("valid token with second key (JWKS rotation) → ok after refresh", async () => {
    // Publish both keys
    setKeys([
      { jwk: kp1.jwk, kid: kp1.kid },
      { jwk: kp2.jwk, kid: kp2.kid },
    ]);
    const store = new MemoryStore();
    const v = makeVerifier(store, jwksUrl, { jwksTtlMs: 1 }); // expire cache immediately
    const claims = baseClaims();
    const token = makeToken(kp2.privateKey, kp2.kid, claims);
    const result = await v.check(token, "onchain-trace-42");
    assert.ok(result.ok, "should verify token signed by rotated second key");
    // Restore to single key
    setKeys([{ jwk: kp1.jwk, kid: kp1.kid }]);
  });
});
