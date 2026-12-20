# x402 API: buyer-authenticated payment status (#536)

A buyer whose purchase was interrupted has no clean way to check what happened to their payment without replaying the original bearer header — which is a signed Soroban credential and must never be sent twice unnecessarily.

This document describes two read-only, side-effect-free endpoints added in #536.

---

## Overview

```
POST /payments/:paymentId/challenge
GET  /payments/:paymentId/status
```

The buyer computes `paymentId = sha256("<network>\n<innerTxHash>")` from their journal's signed transaction (same formula as the server uses in `payment-ledger.ts`). They then:

1. `POST /payments/:paymentId/challenge` to get a short-lived server challenge.
2. Sign a fixed message string with their wallet (SEP-53 message signature).
3. `GET /payments/:paymentId/status` with the challenge and signature in headers.

No bearer payment header is sent or required.

---

## POST /payments/:paymentId/challenge

Returns a stateless HMAC challenge. No ledger read is performed. Unknown and known ids get a challenge with the same shape, so this route is not an oracle for whether a payment exists.

**Request:** no body, no authentication.

**Response 200:**
```json
{ "challenge": "1750000000.abc123…", "expiresAt": 1750000120 }
```

- `challenge`: `<unix-secs-exp>.<base64url-HMAC>` — expires 120 s after issue.
- `expiresAt`: Unix seconds when the challenge expires.

**Response 404:** `paymentId` is not 64 hex characters.

---

## GET /payments/:paymentId/status

**Required headers:**

| Header | Value |
|---|---|
| `X-OracleDesk-Payer` | G… strkey of the paying account |
| `X-OracleDesk-Challenge` | Challenge from the challenge endpoint |
| `X-OracleDesk-Payer-Signature` | Base64 SEP-53 signature (see below) |

**SEP-53 message format:**

```
oracledesk-x402-status-v1\n<paymentId>\n<challenge>
```

The signature is `ed25519(sha256("Stellar Signed Message:\n" + message))`, base64-encoded. This is the format produced by Freighter's `signMessage` and by `Keypair.sign(sha256(prefix + message))` in js-stellar-sdk.

**Responses:**

| Code | Meaning |
|---|---|
| `200` | Authenticated; body is a `PaymentStatusView` (see below) |
| `404 not_found` | Unknown id, foreign payer, bad/expired challenge, contract payer |
| `429 rate_limited` | Per-`paymentId` limit exceeded (default 10/min); `Retry-After` header set |

The 404 body is always `{ "error": "not_found", "message": "Payment not found" }`. It is returned identically for all authentication failures so the route is not an oracle for whether a payment exists.

---

## PaymentStatusView

```ts
interface PaymentStatusView {
  paymentId: string;
  traceId: string;
  network: string;
  state: BuyerState;
  settlementTx?: string;   // when settled or delivered
  refundTx?: string;       // when refunded
  redeliverUntil?: number; // unix secs: how long the content stays re-downloadable
  refundEta?: number;      // unix secs: best-effort refund ETA; omitted when unknown
  nextAction: "wait" | "redownload" | "none" | "contact_support" | "safe_to_repay";
}

type BuyerState =
  | "processing"    // verifying or settling
  | "deliverable"   // settled but not yet delivered
  | "delivered"     // content delivered
  | "reconciling"   // indeterminate outcome; server is investigating
  | "failed"        // payment definitely failed; safe to retry
  | "refund_pending"
  | "refunded"
  | "refund_failed";
```

---

## Internal state mapping

| Internal `PaymentState` | `BuyerState` | `nextAction` |
|---|---|---|
| `verifying` | `processing` | `wait` |
| `settling` | `processing` | `wait` |
| `settled` | `deliverable` | `redownload` (inside redelivery window), else `wait` |
| `delivered` | `delivered` | `redownload` (inside window), `none` (past window) |
| `failed` | `failed` | **`safe_to_repay`** |
| `failed_unconfirmed` | `reconciling` | `wait` |
| `failed_final` | `failed` | **`safe_to_repay`** |
| `needs_operator` | `reconciling` | `contact_support` |
| `indeterminate` | `reconciling` | `wait` |
| `refund_pending` | `refund_pending` | `wait` |
| `refunding` | `refund_pending` | `wait` |
| `refunded` | `refunded` | `wait` |
| `refund_failed` | `refund_failed` | `contact_support` |

**`safe_to_repay` appears only for `failed` and `failed_final`**: these are the only states where the payment is confirmed to have never settled. `failed_unconfirmed` maps to `reconciling` / `wait` to prevent double-charging.

---

## Frontend journal mapping

The Frontend's `JournalState` can be updated from `PaymentStatusView` as follows:

| `BuyerState` | `nextAction` | Frontend `JournalState` |
|---|---|---|
| `processing` | `wait` | stay `sent` |
| `deliverable` | `redownload` | `settled-undelivered` |
| `delivered` | `redownload` or `none` | `delivered` |
| `reconciling` | `wait` | stay `sent` |
| `failed` | `safe_to_repay` | `failed-retryable` |
| `refund_pending` | `wait` | stay `sent` |
| `refunded` | `wait` | set `refundTx`; mark resolved |
| `refund_failed` | `contact_support` | `failed-retryable` (with support prompt) |

---

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `X402_STATUS_CHALLENGE_KEY` | *(random per process)* | Base64, ≥32 bytes. HMAC key for challenge MACs. Must be shared across replicas; unset in a multi-replica deployment causes cross-replica challenge failures. |
| `X402_STATUS_RATE_PER_MIN` | `10` | Per-`paymentId` rate limit for `GET /payments/:paymentId/status`. |

---

## Security notes

- The challenge route never reads the ledger, so it cannot leak whether a payment exists.
- The status route performs a constant-time ledger read even on signature failure, equalising response time.
- Challenges expire after 120 s. A replayed valid signature within that window leaks nothing new because the route is read-only.
- Contract accounts (`C…`) cannot produce an Ed25519 message signature and always get 404.
- Responses never expose `auths`, `payer`, `responseBody`, `traceBytes`, `error`, or `reconcileReason`.
