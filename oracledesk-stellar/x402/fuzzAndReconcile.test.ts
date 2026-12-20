import { describe, expect, it } from 'vitest';
import { marketConserved, reconciliationDecision, refundShouldSubmit, vaultConserved } from './fuzzAndReconcile';

describe('fuzz and reconciliation', () => {
  it('checks vault conservation (#525)', () => {
    expect(vaultConserved(100n, 150n, 50n)).toBe(true);
    expect(vaultConserved(100n, 140n, 50n)).toBe(false);
  });

  it('checks market conservation (#526)', () => {
    expect(marketConserved(40n, [30n, 30n], 100n)).toBe(true);
    expect(marketConserved(40n, [30n, 20n], 100n)).toBe(false);
  });

  it('keeps absent payments indeterminate (#527)', () => {
    expect(reconciliationDecision(true, false)).toBe('settled');
    expect(reconciliationDecision(false, true)).toBe('indeterminate');
  });

  it('prevents duplicate refund submissions (#528)', () => {
    expect(refundShouldSubmit('pending', null)).toBe(true);
    expect(refundShouldSubmit('submitted', 'hash')).toBe(false);
    expect(refundShouldSubmit('succeeded', null)).toBe(false);
  });
});
