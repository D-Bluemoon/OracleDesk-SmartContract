/**
 * x402 trust-boundary helpers for #530, #531, #532, #534.
 */

/** #530: stuck payments are limited to the states a human must resolve. */
export const OPERATOR_STATES = ['indeterminate', 'needs_operator', 'failed_unconfirmed'] as const;

export function isOperatorState(state: string): boolean {
  return (OPERATOR_STATES as readonly string[]).includes(state);
}

/** #531: facilitator success is not proof until the chain check passes. */
export function canMarkSettled(chainConfirmed: boolean, facilitatorSuccess: boolean): boolean {
  return facilitatorSuccess && chainConfirmed;
}

/** #532: refund receipts carry their own domain, separate from settlement. */
export const REFUND_RECEIPT_DOMAIN = 'oracledesk-x402-refund-v1';

export function refundReceiptFields(paymentId: string, refundTx: string) {
  return { domain: REFUND_RECEIPT_DOMAIN, paymentId, refundTx } as const;
}

/** #534: ingestion uses signed receipt fields, never the admin token. */
export function ingestionShape(receipt: {
  traceHash: string;
  payer: string;
  amountRaw: string;
  settlementTx: string;
}) {
  return {
    traceHash: receipt.traceHash,
    payer: receipt.payer,
    amountRaw: receipt.amountRaw,
    settlementTx: receipt.settlementTx,
  };
}
