/**
 * Stateful fuzz and x402 reconciliation helpers for #525-#528.
 */

/** #525: treasury vault conservation invariant. */
export function vaultConserved(before: bigint, after: bigint, delta: bigint): boolean {
  return after === before + delta;
}

/** #526: market-core per-market conservation invariant. */
export function marketConserved(reserve: bigint, positions: readonly bigint[], minted: bigint): boolean {
  return positions.reduce((sum, p) => sum + p, reserve) === minted;
}

/** #527: reconciliation must not treat an absent transaction as non-payment. */
export function reconciliationDecision(txFound: boolean, expired: boolean): 'settled' | 'indeterminate' {
  if (txFound) return 'settled';
  return expired ? 'indeterminate' : 'indeterminate';
}

/** #528: refund idempotency across RPC retention gaps. */
export function refundShouldSubmit(state: string, txHash: string | null): boolean {
  return state !== 'submitted' && state !== 'succeeded' && txHash === null;
}
