import { describe, expect, it } from 'vitest';
import {
  canMarkSettled,
  ingestionShape,
  isOperatorState,
  refundReceiptFields,
  REFUND_RECEIPT_DOMAIN,
} from './trustBoundary';

describe('x402 trust boundary', () => {
  it('lists only human-resolvable states (#530)', () => {
    expect(isOperatorState('needs_operator')).toBe(true);
    expect(isOperatorState('settled')).toBe(false);
  });

  it('requires chain confirmation before settled (#531)', () => {
    expect(canMarkSettled(true, true)).toBe(true);
    expect(canMarkSettled(false, true)).toBe(false);
  });

  it('uses a distinct refund receipt domain (#532)', () => {
    expect(refundReceiptFields('p1', 'hash').domain).toBe(REFUND_RECEIPT_DOMAIN);
  });

  it('exposes exact ingestion fields without admin data (#534)', () => {
    const receipt = { traceHash: 't', payer: 'G', amountRaw: '100', settlementTx: 'h' };
    expect(ingestionShape(receipt)).toEqual(receipt);
  });
});
