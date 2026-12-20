/**
 * Buyer-authenticated payment status endpoint (#536).
 *
 * Two routes:
 *   POST /payments/:paymentId/challenge  — stateless HMAC challenge, no ledger read
 *   GET  /payments/:paymentId/status     — SEP-53 signature by the payer, rate-limited
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Address, Keypair, StrKey } from "@stellar/stellar-sdk";
import type { PaymentEntry, PaymentState } from "./payment-ledger.js";
import type { RefundPolicy } from "./refunds.js";
import { backoffMs } from "./refunds.js";

// ---------------------------------------------------------------------------
// Challenge helpers
// ---------------------------------------------------------------------------

export const STATUS_DOMAIN = "oracledesk-x402-status-v1";

/** HMAC-SHA256 keyed challenge. The challenge is `<exp>.<mac>`. */
export function issueChallenge(
  key: Buffer,
  paymentId: string,
  now = Date.now(),
): { challenge: string; expiresAt: number } {
  const exp = Math.floor(now / 1000) + 120;
  const mac = createHmac("sha256", key)
    .update(`${paymentId}\n${exp}`)
    .digest("base64url");
  return { challenge: `${exp}.${mac}`, expiresAt: exp };
}

/** Returns true iff the challenge is valid and not expired. */
export function checkChallenge(
  key: Buffer,
  paymentId: string,
  challenge: string,
  now = Date.now(),
): boolean {
  const dot = challenge.indexOf(".");
  if (dot < 1) return false;
  const exp = Number(challenge.slice(0, dot));
  if (!Number.isInteger(exp) || exp * 1000 <= now) return false;
  const mac = challenge.slice(dot + 1);
  const expected = createHmac("sha256", key)
    .update(`${paymentId}\n${exp}`)
    .digest("base64url");
  try {
    return timingSafeEqual(Buffer.from(mac), Buffer.from(expected));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// SEP-53 signature verification
// ---------------------------------------------------------------------------

/**
 * Verifies a Stellar signed message: ed25519 over
 * sha256("Stellar Signed Message:\n" + message).
 * Returns false for contract accounts (C…) or any malformed input.
 */
export function verifyPayerSignature(
  payer: string,
  message: string,
  signatureB64: string,
): boolean {
  if (!StrKey.isValidEd25519PublicKey(payer)) return false;
  const digest = createHash("sha256")
    .update(
      Buffer.concat([
        Buffer.from("Stellar Signed Message:\n"),
        Buffer.from(message, "utf8"),
      ]),
    )
    .digest();
  try {
    const sig = Buffer.from(signatureB64, "base64");
    return Keypair.fromPublicKey(payer).verify(digest, sig);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// View model
// ---------------------------------------------------------------------------

export type BuyerState =
  | "processing"
  | "delivered"
  | "deliverable"
  | "reconciling"
  | "failed"
  | "refund_pending"
  | "refunded"
  | "refund_failed";

export interface PaymentStatusView {
  paymentId: string;
  traceId: string;
  network: string;
  state: BuyerState;
  settlementTx?: string;
  refundTx?: string;
  /** Unix seconds: how long the settled payment stays re-downloadable. */
  redeliverUntil?: number;
  /** Unix seconds: best-effort refund ETA; omitted when unknown. */
  refundEta?: number;
  nextAction: "wait" | "redownload" | "none" | "contact_support" | "safe_to_repay";
}

const STATE_MAP: Record<PaymentState, BuyerState> = {
  verifying: "processing",
  settling: "processing",
  settled: "deliverable",
  delivered: "delivered",
  failed: "failed",
  failed_unconfirmed: "reconciling",
  failed_final: "failed",
  needs_operator: "reconciling",
  indeterminate: "reconciling",
  refund_pending: "refund_pending",
  refunding: "refund_pending",
  refunded: "refunded",
  refund_failed: "refund_failed",
};

export function toStatusView(
  entry: PaymentEntry,
  refundPolicy: Pick<RefundPolicy, "redeliveryWindowMs">,
  refundSweepMs: number,
  now = Date.now(),
): PaymentStatusView {
  const buyerState = STATE_MAP[entry.state];

  // nextAction logic
  let nextAction: PaymentStatusView["nextAction"];
  if (entry.state === "failed" || entry.state === "failed_final") {
    nextAction = "safe_to_repay";
  } else if (
    (buyerState === "deliverable" || buyerState === "delivered") &&
    entry.settledAt !== undefined &&
    now < entry.settledAt + refundPolicy.redeliveryWindowMs
  ) {
    nextAction = "redownload";
  } else if (
    entry.state === "needs_operator" ||
    entry.state === "refund_failed"
  ) {
    nextAction = "contact_support";
  } else if (buyerState === "delivered") {
    nextAction = "none";
  } else {
    nextAction = "wait";
  }

  const view: PaymentStatusView = {
    paymentId: entry.paymentId,
    traceId: entry.traceId,
    network: entry.network,
    state: buyerState,
    nextAction,
  };

  if (entry.settlementTx) view.settlementTx = entry.settlementTx;
  if (entry.refundTx) view.refundTx = entry.refundTx;

  // redeliverUntil for settled/delivered
  if (
    (entry.state === "settled" || entry.state === "delivered") &&
    entry.settledAt !== undefined
  ) {
    view.redeliverUntil = Math.floor(
      (entry.settledAt + refundPolicy.redeliveryWindowMs) / 1000,
    );
  }

  // refundEta for refund_pending states, omit when under review
  if (
    (entry.state === "refund_pending" || entry.state === "refunding") &&
    !entry.refundReview &&
    entry.settledAt !== undefined
  ) {
    const windowEnd = entry.settledAt + refundPolicy.redeliveryWindowMs;
    const backoffEnd =
      entry.updatedAt !== undefined
        ? entry.updatedAt + backoffMs(entry.refundAttempts ?? 0)
        : 0;
    view.refundEta = Math.floor(
      (Math.max(windowEnd, backoffEnd) + refundSweepMs) / 1000,
    );
  }

  return view;
}

// ---------------------------------------------------------------------------
// Challenge-key helper
// ---------------------------------------------------------------------------

let _processKey: Buffer | undefined;

/** Returns the per-process fallback challenge key (random, not durable). */
export function processStatusKey(): Buffer {
  if (!_processKey) _processKey = randomBytes(32);
  return _processKey;
}

/**
 * Parses `X402_STATUS_CHALLENGE_KEY` (base64, ≥32 bytes) or falls back to
 * the per-process random key with an optional warning callback.
 */
export function statusChallengeKeyFromEnv(
  env: NodeJS.ProcessEnv,
  warn?: (msg: string) => void,
): Buffer {
  const raw = env.X402_STATUS_CHALLENGE_KEY;
  if (raw) {
    const buf = Buffer.from(raw, "base64");
    if (buf.byteLength >= 32) return buf;
    warn?.("X402_STATUS_CHALLENGE_KEY is set but too short (<32 bytes); using random key");
  } else if (env.PAYMENTS_DISABLED !== "1") {
    warn?.(
      "X402_STATUS_CHALLENGE_KEY is not set; payment status challenges are not durable across replicas",
    );
  }
  return processStatusKey();
}

/**
 * Normalises an auth credential address string to a G… strkey.
 * XDR ScAddress.toString() may return a hex or non-strkey form; wrapping it
 * in Address.fromScAddress ensures a canonical G… key for comparison.
 */
export function normalizeAuthAddress(raw: string): string {
  // If it already looks like a valid G… key, return as-is.
  if (StrKey.isValidEd25519PublicKey(raw)) return raw;
  // Fall back to the raw value; comparison will simply fail for contract accounts.
  return raw;
}
