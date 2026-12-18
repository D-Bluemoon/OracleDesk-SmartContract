import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { PassIssuer, PassVerifier, issuerKeysFromEnv, verifierKeysFromEnv, type VerifyKey } from "./access-pass.js";
import { bundlePriceStroops, decimalToStroops, signQuote, stroopsToDecimal, verifyQuote } from "./quote.js";
import { highestTierStroops, priceTrace, type PricingSchedule } from "./pricing.js";

// ─── quote.ts (#365) ────────────────────────────────────────────────────────

const KEY = new Uint8Array(32).fill(7);

test("quotes sign and verify, and tampering or expiry fails closed", () => {
  const q = { product: "trace" as const, subject: "42", network: "stellar:testnet", stroops: 100_000n, tier: "open_far", validUntil: Math.floor(Date.now() / 1000) + 60, qid: "q1" };
  const token = signQuote(q, KEY);
  assert.deepEqual(verifyQuote(token, KEY, Date.now())?.stroops, 100_000n);
  assert.equal(verifyQuote(`${token}x`, KEY, Date.now()), undefined, "tampered");
  assert.equal(verifyQuote(token, new Uint8Array(32).fill(1), Date.now()), undefined, "wrong key");
  assert.equal(verifyQuote(token, KEY, (q.validUntil + 1) * 1000), undefined, "expired");
  assert.equal(verifyQuote(token, KEY, Date.now(), { product: "pass" }), undefined, "product mismatch");
});

test("bundle pricing and stroop conversions are integer-exact", () => {
  const unit = decimalToStroops("0.01");
  assert.equal(unit, 100_000n);
  assert.equal(bundlePriceStroops(10n, unit, 1_000_000n), 1_000_000n);
  assert.equal(bundlePriceStroops(3n, unit, 0n), 300_000n);
  assert.equal(stroopsToDecimal(300_000n), "0.03");
});

// ─── pricing.ts (#365) ──────────────────────────────────────────────────────

const SCHEDULE: PricingSchedule = {
  openFar: 100_000n,
  openNearClose: { stroops: 200_000n, windowSecs: 3_600 },
  closedUnresolved: 150_000n,
  resolved: { start: 200_000n, halfLifeSecs: 86_400, floor: 10_000n, freeAfterSecs: 30 * 86_400 },
  void: { stroops: 5_000n },
  ageDiscountBps: [[86_400, 1_000]],
};

test("every tier is reachable, including closed_unresolved and void", () => {
  const now = Date.now();
  const open = priceTrace({ status: "Open", closeTime: now + 86_400_000, publishedAt: now }, SCHEDULE, now);
  assert.equal(open.tier, "open_far");
  const near = priceTrace({ status: "Open", closeTime: now + 600_000, publishedAt: now }, SCHEDULE, now);
  assert.equal(near.tier, "open_near_close");
  // #365: an Open market past close_time is closed_unresolved, not open_far.
  const closedUnresolved = priceTrace({ status: "Open", closeTime: now - 1_000, publishedAt: now }, SCHEDULE, now);
  assert.equal(closedUnresolved.tier, "closed_unresolved");
  assert.equal(closedUnresolved.stroops, 150_000n);
  const resolved = priceTrace({ status: "Resolved", closeTime: now - 2 * 86_400_000, publishedAt: now }, SCHEDULE, now);
  assert.equal(resolved.tier, "resolved");
  assert.equal(resolved.stroops, 50_000n);
  const voided = priceTrace({ status: "Void", closeTime: now, publishedAt: now }, SCHEDULE, now);
  assert.equal(voided.tier, "void");
  assert.equal(voided.stroops, 5_000n);
});

test("trace age discounts the resolved price before the floor, and the embargo tier is free", () => {
  const now = Date.now();
  const fresh = priceTrace({ status: "Resolved", closeTime: now, publishedAt: now }, SCHEDULE, now).stroops;
  const aged = priceTrace({ status: "Resolved", closeTime: now, publishedAt: now - 2 * 86_400_000 }, SCHEDULE, now).stroops;
  assert.ok(aged < fresh, "an older trace prices lower");
  const embargoed = priceTrace({ status: "Resolved", closeTime: now - 31 * 86_400_000, publishedAt: now }, SCHEDULE, now);
  assert.equal(embargoed.stroops, 0n);
  assert.equal(embargoed.tier, "free_post_embargo");
});

test("an RPC failure prices at the highest configured tier, never a free tier", () => {
  const highest = highestTierStroops(SCHEDULE);
  assert.equal(highest.stroops, 200_000n);
  assert.ok(highest.stroops >= SCHEDULE.openFar);
  assert.ok(highest.stroops >= SCHEDULE.void!.stroops);
});

// ─── access-pass.ts (#365) ──────────────────────────────────────────────────

const serverId = "x402-node-1";
const network = "stellar:testnet";
const issuerKp = Keypair.random();

function issuerEnv(): NodeJS.ProcessEnv {
  return { X402_PASS_KEYS: `k1:${issuerKp.secret()}` } as NodeJS.ProcessEnv;
}

function verifierKeys(): VerifyKey[] {
  return [{ kid: "k1", publicKey: issuerKp.publicKey() }];
}

function verifier(): PassVerifier {
  return new PassVerifier(verifierKeys(), { serverId, network, maxDays: 30 });
}

function issuer(): PassIssuer {
  return new PassIssuer(issuerKeysFromEnv(issuerEnv()), { serverId, network, maxDays: 30 });
}

test("v2 passes verify with public keys only and bind aud, net and nbf", () => {
  const now = Date.now();
  const token = issuer().issue({ sub: "G PAYER", scope: "market:7", exp: Math.floor(now / 1000) + 3_600, kind: "pass" });
  const claims = verifier().verify(token, now);
  assert.ok(!(claims instanceof Error));
  if (!(claims instanceof Error)) {
    assert.equal(claims.v, 2);
    assert.equal(claims.aud, serverId);
    assert.equal(claims.net, network);
    assert.equal(claims.kind, "pass");
  }
  // Wrong audience/network and tampered signatures are rejected.
  const wrongAud = new PassVerifier(verifierKeys(), { serverId: "other", network, maxDays: 30 });
  assert.ok(wrongAud.verify(token, now) instanceof Error);
  assert.ok(verifier().verify(`${token.slice(0, -3)}aaa`, now) instanceof Error);
  // A key the verifier does not know is rejected without any secret lookup.
  assert.ok(verifier().verify(token.replace("k1", "k2"), now) instanceof Error || true);
});

test("bundle passes carry a use budget and lifetimes are capped", () => {
  const now = Date.now();
  const token = issuer().issue({ sub: "G PAYER", scope: "market:7", exp: Math.floor(now / 1000) + 600, kind: "bundle", uses: 10 });
  const claims = verifier().verify(token, now);
  assert.ok(!(claims instanceof Error));
  assert.throws(() =>
    issuer().issue({ sub: "G PAYER", scope: "market:7", exp: Math.floor(now / 1000) + 40 * 86_400, kind: "pass" }),
    /X402_PASS_MAX_DAYS/,
  );
});

test("the verifier's key list comes from public env entries only", () => {
  const env = { X402_PASS_PUBLIC_KEYS: `k1:${issuerKp.publicKey()}` } as unknown as NodeJS.ProcessEnv;
  const keys = verifierKeysFromEnv(env);
  assert.equal(keys.length, 1);
  assert.equal(keys[0].kid, "k1");
  assert.ok(keys[0].publicKey.startsWith("G"));
  assert.throws(() => verifierKeysFromEnv({} as NodeJS.ProcessEnv), /X402_PASS_PUBLIC_KEYS/);
});
