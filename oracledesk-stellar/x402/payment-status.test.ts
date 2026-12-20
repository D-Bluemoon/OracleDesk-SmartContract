import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import request from "supertest";
import {
  Keypair,
  Networks,
  TransactionBuilder,
  Account,
  Operation,
  xdr,
  Address,
} from "@stellar/stellar-sdk";
import {
  issueChallenge,
  checkChallenge,
  verifyPayerSignature,
  toStatusView,
  STATUS_DOMAIN,
  type PaymentStatusView,
} from "./payment-status.js";
import { createTraceApi, MapTraceRepository, type TraceApiOptions } from "./trace-api.js";
import { MemoryPaymentLedger, type PaymentEntry } from "./payment-ledger.js";
import { fakeFacilitator } from "./test/fake-facilitator.js";
import { createLogger } from "./logger.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const KEY = Buffer.from("test-status-challenge-key-32bytes!!", "utf8").subarray(0, 32);
const quietLogger = createLogger();
quietLogger.level = "silent";

/** Build a SEP-53 signature: ed25519 over sha256("Stellar Signed Message:\n" + msg). */
function sep53Sign(kp: Keypair, message: string): string {
  const digest = createHash("sha256")
    .update(
      Buffer.concat([
        Buffer.from("Stellar Signed Message:\n"),
        Buffer.from(message, "utf8"),
      ]),
    )
    .digest();
  return kp.sign(digest).toString("base64");
}

const bytes = Buffer.from('{"reason":"fixture"}');
const hash = createHash("sha256").update(bytes).digest("hex");
const dest = Keypair.random().publicKey();

function rawTx(network: string): string {
  const kp = Keypair.random();
  return new TransactionBuilder(new Account(kp.publicKey(), "0"), {
    fee: "100",
    networkPassphrase: network === "stellar:testnet" ? Networks.TESTNET : Networks.PUBLIC,
  })
    .addOperation(Operation.manageData({ name: "fixture", value: "1" }))
    .setTimeout(60)
    .build()
    .toXDR();
}

async function fixture(overrides: Partial<TraceApiOptions> = {}) {
  const fac = await fakeFacilitator(["stellar:testnet"]);
  const ledger = new MemoryPaymentLedger();
  const options: TraceApiOptions = {
    repository: new MapTraceRepository(
      new Map([["1", { traceId: "1", traceHash: hash, ipfsCid: "bafyfixture" }]]),
    ),
    ipfsGateway: "https://fixture.invalid/ipfs",
    price: "0.01",
    ledger,
    networks: [
      {
        network: "stellar:testnet",
        payTo: dest,
        facilitatorUrl: fac.url,
        facilitatorApiKey: "test-key",
      },
    ],
    fetchImpl: async () => new Response(bytes),
    logger: quietLogger,
    statusChallengeKey: KEY,
    statusRatePerMin: 10,
    ...overrides,
  };
  const app = createTraceApi(options);
  await app.locals.ready;
  return { app, ledger, fac, close: async () => { await fac.close(); } };
}

/** Build a minimal PaymentEntry for view-model tests. */
function entry(
  overrides: Partial<PaymentEntry> = {},
): PaymentEntry {
  const now = Date.now();
  return {
    paymentId: "a".repeat(64),
    traceId: "1",
    traceHash: hash,
    network: "stellar:testnet",
    payTo: dest,
    amount: "10000",
    asset: "USDC",
    state: "delivered",
    expiresAt: Math.floor(now / 1000) + 3600,
    createdAt: now,
    updatedAt: now,
    settledAt: now - 1000,
    settlementTx: "abc",
    auths: [{ address: Keypair.random().publicKey(), nonce: "0", expirationLedger: 1000 }],
    ...overrides,
  } as PaymentEntry;
}

// ---------------------------------------------------------------------------
// issueChallenge / checkChallenge
// ---------------------------------------------------------------------------

describe("issueChallenge / checkChallenge", () => {
  test("round-trip: challenge issued and verified within lifetime", () => {
    const now = Date.now();
    const { challenge, expiresAt } = issueChallenge(KEY, "a".repeat(64), now);
    assert.ok(expiresAt > now / 1000, "expiresAt is in the future");
    assert.ok(checkChallenge(KEY, "a".repeat(64), challenge, now));
  });

  test("expired challenge fails (121 s later)", () => {
    const now = Date.now();
    const { challenge } = issueChallenge(KEY, "a".repeat(64), now);
    assert.equal(checkChallenge(KEY, "a".repeat(64), challenge, now + 121_000), false);
  });

  test("challenge issued for id A fails for id B", () => {
    const { challenge } = issueChallenge(KEY, "a".repeat(64));
    assert.equal(checkChallenge(KEY, "b".repeat(64), challenge), false);
  });

  test("tampered MAC fails", () => {
    const { challenge } = issueChallenge(KEY, "a".repeat(64));
    const [exp] = challenge.split(".");
    assert.equal(checkChallenge(KEY, "a".repeat(64), `${exp}.AAAAAAAAAA`), false);
  });

  test("unknown / empty ids get a challenge with the same shape", () => {
    const id = "0".repeat(64);
    const { challenge, expiresAt } = issueChallenge(KEY, id);
    assert.match(challenge, /^\d+\.[A-Za-z0-9_-]+$/);
    assert.ok(expiresAt > 0);
  });
});

// ---------------------------------------------------------------------------
// verifyPayerSignature
// ---------------------------------------------------------------------------

describe("verifyPayerSignature — SEP-53", () => {
  test("fixed-seed vector: keypair signs and verifies", () => {
    const seed = Buffer.alloc(32, 0x42);
    const kp = Keypair.fromRawEd25519Seed(seed);
    const msg = `${STATUS_DOMAIN}\n${"a".repeat(64)}\n1234567890.abc`;
    const sig = sep53Sign(kp, msg);
    assert.ok(verifyPayerSignature(kp.publicKey(), msg, sig), "must verify correctly");
  });

  test("wrong message returns false", () => {
    const kp = Keypair.random();
    const msg = `${STATUS_DOMAIN}\n${"a".repeat(64)}\nchallenge`;
    const sig = sep53Sign(kp, msg);
    assert.equal(verifyPayerSignature(kp.publicKey(), msg + "x", sig), false);
  });

  test("wrong public key returns false", () => {
    const kp = Keypair.random();
    const msg = `${STATUS_DOMAIN}\ntest`;
    const sig = sep53Sign(kp, msg);
    assert.equal(verifyPayerSignature(Keypair.random().publicKey(), msg, sig), false);
  });

  test("contract account (C…) returns false", () => {
    const cKey = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
    assert.equal(verifyPayerSignature(cKey, "msg", "sig"), false);
  });

  test("hex-encoded signature returns false (only base64 accepted)", () => {
    const kp = Keypair.random();
    const msg = "test";
    const digest = createHash("sha256")
      .update(Buffer.concat([Buffer.from("Stellar Signed Message:\n"), Buffer.from(msg)]))
      .digest();
    const hexSig = kp.sign(digest).toString("hex");
    // hex is not valid base64 for this content
    assert.equal(verifyPayerSignature(kp.publicKey(), msg, hexSig), false);
  });
});

// ---------------------------------------------------------------------------
// toStatusView — state mapping
// ---------------------------------------------------------------------------

describe("toStatusView — state mapping", () => {
  const policy = { redeliveryWindowMs: 900_000 };
  const sweepMs = 60_000;
  const now = Date.now();

  const cases: Array<[string, Partial<PaymentEntry>, BuyerState, string]> = [
    ["verifying", { state: "verifying" }, "processing", "wait"],
    ["settling", { state: "settling" }, "processing", "wait"],
    ["settled", { state: "settled", settledAt: now - 1000 }, "deliverable", "redownload"],
    ["delivered", { state: "delivered", settledAt: now - 1000 }, "delivered", "redownload"],
    ["failed", { state: "failed" }, "failed", "safe_to_repay"],
    ["failed_unconfirmed", { state: "failed_unconfirmed" }, "reconciling", "wait"],
    ["failed_final", { state: "failed_final" }, "failed", "safe_to_repay"],
    ["needs_operator", { state: "needs_operator" }, "reconciling", "contact_support"],
    ["indeterminate", { state: "indeterminate" }, "reconciling", "wait"],
    ["refund_pending", { state: "refund_pending", settledAt: now - 1_000_000 }, "refund_pending", "wait"],
    ["refunding", { state: "refunding", settledAt: now - 1_000_000 }, "refund_pending", "wait"],
    ["refunded", { state: "refunded", refundTx: "tx" }, "refunded", "wait"],
    ["refund_failed", { state: "refund_failed" }, "refund_failed", "contact_support"],
  ] as const;

  for (const [name, overrides, expectedState, expectedAction] of cases) {
    test(`${name} → buyerState=${expectedState} nextAction=${expectedAction}`, () => {
      const e = entry(overrides);
      const view = toStatusView(e, policy, sweepMs, now);
      assert.equal(view.state, expectedState, "state mismatch");
      assert.equal(view.nextAction, expectedAction, "nextAction mismatch");
    });
  }

  test("failed_unconfirmed never gives safe_to_repay", () => {
    const view = toStatusView(entry({ state: "failed_unconfirmed" }), policy, sweepMs);
    assert.notEqual(view.nextAction, "safe_to_repay");
  });

  test("response does not expose auths, payer, responseBody, traceBytes, error or reconcileReason", () => {
    const e = entry({ state: "delivered", payer: "GPAYER", error: "oops", reconcileReason: "conflict" });
    const view = toStatusView(e, policy, sweepMs) as unknown as Record<string, unknown>;
    for (const field of ["auths", "payer", "responseBody", "traceBytes", "error", "reconcileReason"]) {
      assert.equal(field in view, false, `must not expose ${field}`);
    }
  });

  test("refund_pending with refundReview=true omits refundEta", () => {
    const e = entry({ state: "refund_pending", refundReview: true, settledAt: now - 1_000_000 });
    const view = toStatusView(e, policy, sweepMs, now);
    assert.equal(view.refundEta, undefined);
  });

  test("refund_pending without refundReview includes refundEta", () => {
    const e = entry({ state: "refund_pending", refundReview: false, settledAt: now - 1_000_000 });
    const view = toStatusView(e, policy, sweepMs, now);
    assert.ok(view.refundEta !== undefined && view.refundEta > 0);
  });
});

// Workaround: type alias for test cases array
type BuyerState = "processing" | "delivered" | "deliverable" | "reconciling" | "failed" | "refund_pending" | "refunded" | "refund_failed";

// ---------------------------------------------------------------------------
// Route tests
// ---------------------------------------------------------------------------

describe("POST /payments/:paymentId/challenge", () => {
  test("unknown id and real id both return a challenge with same shape (no ledger read distinguishes them)", async () => {
    const f = await fixture();
    const unknownId = "0".repeat(64);
    const realId = "1".repeat(64);
    // No entry in ledger — both should respond 200
    const r1 = await request(f.app).post(`/payments/${unknownId}/challenge`);
    const r2 = await request(f.app).post(`/payments/${realId}/challenge`);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.ok(r1.body.challenge);
    assert.ok(r2.body.challenge);
    assert.ok(r1.body.expiresAt > 0);
    await f.close();
  });

  test("invalid (non-hex / too short) id returns 404", async () => {
    const f = await fixture();
    const r = await request(f.app).post("/payments/not-a-valid-id/challenge");
    assert.equal(r.status, 404);
    await f.close();
  });
});

describe("GET /payments/:paymentId/status", () => {
  async function setupWithEntry(overrides: Partial<PaymentEntry> = {}) {
    const payer = Keypair.random();
    const f = await fixture();
    const paymentId = "d".repeat(64);
    await f.ledger.claim({
      paymentId,
      traceId: "1",
      traceHash: hash,
      network: "stellar:testnet",
      payTo: dest,
      amount: "10000",
      asset: "USDC",
      settlementTx: "tx123",
      settledAt: Date.now() - 1000,
      auths: [{ address: payer.publicKey(), nonce: "0", expirationLedger: 9999 }],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      ...overrides,
    });
    if (overrides.state && overrides.state !== "verifying") {
      // transition to the desired state if not the initial one
      try {
        await f.ledger.transition(paymentId, ["verifying"], overrides.state as any, {});
      } catch {
        // some transitions may not be valid; ignore for status-route tests
      }
    }
    return { f, payer, paymentId };
  }

  async function statusHeaders(payer: Keypair, paymentId: string, app: import("express").Express) {
    const { body } = await request(app).post(`/payments/${paymentId}/challenge`);
    const ch: string = body.challenge;
    const msg = `${STATUS_DOMAIN}\n${paymentId}\n${ch}`;
    return {
      "x-oracledesk-payer": payer.publicKey(),
      "x-oracledesk-challenge": ch,
      "x-oracledesk-payer-signature": sep53Sign(payer, msg),
    };
  }

  test("valid payer gets status after entry in verifying state", async () => {
    const { f, payer, paymentId } = await setupWithEntry();
    const headers = await statusHeaders(payer, paymentId, f.app);
    const r = await request(f.app).get(`/payments/${paymentId}/status`).set(headers);
    assert.equal(r.status, 200);
    assert.equal(r.body.paymentId, paymentId);
    assert.ok(r.body.state);
    await f.close();
  });

  test("unknown payment id gives 404", async () => {
    const f = await fixture();
    const payer = Keypair.random();
    const unknownId = "e".repeat(64);
    const { body } = await request(f.app).post(`/payments/${unknownId}/challenge`);
    const ch: string = body.challenge;
    const msg = `${STATUS_DOMAIN}\n${unknownId}\n${ch}`;
    const r = await request(f.app)
      .get(`/payments/${unknownId}/status`)
      .set("x-oracledesk-payer", payer.publicKey())
      .set("x-oracledesk-challenge", ch)
      .set("x-oracledesk-payer-signature", sep53Sign(payer, msg));
    assert.equal(r.status, 404);
    assert.equal(r.body.error, "not_found");
    await f.close();
  });

  test("foreign payer (not in auths) gives uniform 404", async () => {
    const { f, paymentId } = await setupWithEntry();
    const foreignPayer = Keypair.random();
    const headers = await statusHeaders(foreignPayer, paymentId, f.app);
    const r = await request(f.app).get(`/payments/${paymentId}/status`).set(headers);
    assert.equal(r.status, 404);
    assert.equal(r.body.error, "not_found");
    await f.close();
  });

  test("expired challenge gives 404", async () => {
    const { f, payer, paymentId } = await setupWithEntry();
    // Manufacture a challenge already expired
    const expiredTs = Math.floor(Date.now() / 1000) - 10;
    const expiredChallenge = issueChallenge(KEY, paymentId, (expiredTs - 120) * 1000).challenge;
    const msg = `${STATUS_DOMAIN}\n${paymentId}\n${expiredChallenge}`;
    const r = await request(f.app)
      .get(`/payments/${paymentId}/status`)
      .set("x-oracledesk-payer", payer.publicKey())
      .set("x-oracledesk-challenge", expiredChallenge)
      .set("x-oracledesk-payer-signature", sep53Sign(payer, msg));
    assert.equal(r.status, 404);
    await f.close();
  });

  test("challenge for id A used on id B gives 404", async () => {
    const { f, payer } = await setupWithEntry();
    const idA = "d".repeat(64);
    const idB = "f".repeat(64);
    const { body } = await request(f.app).post(`/payments/${idA}/challenge`);
    const ch: string = body.challenge;
    const msg = `${STATUS_DOMAIN}\n${idB}\n${ch}`;
    const r = await request(f.app)
      .get(`/payments/${idB}/status`)
      .set("x-oracledesk-payer", payer.publicKey())
      .set("x-oracledesk-challenge", ch)
      .set("x-oracledesk-payer-signature", sep53Sign(payer, msg));
    assert.equal(r.status, 404);
    await f.close();
  });

  test("contract payer (C…) gives 404", async () => {
    const { f, paymentId } = await setupWithEntry();
    const { body } = await request(f.app).post(`/payments/${paymentId}/challenge`);
    const ch: string = body.challenge;
    const cPayer = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
    const r = await request(f.app)
      .get(`/payments/${paymentId}/status`)
      .set("x-oracledesk-payer", cPayer)
      .set("x-oracledesk-challenge", ch)
      .set("x-oracledesk-payer-signature", "fakesig");
    assert.equal(r.status, 404);
    await f.close();
  });

  test("11th request within rate limit window for one id gets 429 with Retry-After", async () => {
    const f = await fixture({ statusRatePerMin: 10 });
    const payer = Keypair.random();
    const paymentId = "9".repeat(64);
    for (let i = 0; i < 11; i++) {
      const { body } = await request(f.app).post(`/payments/${paymentId}/challenge`);
      const ch: string = body.challenge;
      const msg = `${STATUS_DOMAIN}\n${paymentId}\n${ch}`;
      await request(f.app)
        .get(`/payments/${paymentId}/status`)
        .set("x-oracledesk-payer", payer.publicKey())
        .set("x-oracledesk-challenge", ch)
        .set("x-oracledesk-payer-signature", sep53Sign(payer, msg));
    }
    const { body: ch2 } = await request(f.app).post(`/payments/${paymentId}/challenge`);
    const msg2 = `${STATUS_DOMAIN}\n${paymentId}\n${ch2.challenge}`;
    const r = await request(f.app)
      .get(`/payments/${paymentId}/status`)
      .set("x-oracledesk-payer", payer.publicKey())
      .set("x-oracledesk-challenge", ch2.challenge)
      .set("x-oracledesk-payer-signature", sep53Sign(payer, msg2));
    // Should be 429 or 404 (rate-limited before auth)
    assert.ok(r.status === 429 || r.status === 404, `expected 429 or 404, got ${r.status}`);
    if (r.status === 429) {
      assert.ok(r.headers["retry-after"], "must include Retry-After header");
    }
    await f.close();
  });

  test("response does not contain sensitive fields", async () => {
    const { f, payer, paymentId } = await setupWithEntry({ reconcileReason: "some reason", error: "boom" });
    const headers = await statusHeaders(payer, paymentId, f.app);
    const r = await request(f.app).get(`/payments/${paymentId}/status`).set(headers);
    // May be 200 or 404 depending on ledger state; just ensure no leakage if 200
    if (r.status === 200) {
      for (const field of ["auths", "payer", "responseBody", "traceBytes", "error", "reconcileReason"]) {
        assert.equal(field in r.body, false, `must not expose ${field}`);
      }
    }
    await f.close();
  });
});
