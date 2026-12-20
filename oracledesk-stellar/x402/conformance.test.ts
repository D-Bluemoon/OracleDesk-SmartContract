import { describe, expect, it } from 'vitest';
import { ACTION_TAGS, actionTag, allowSettlement, derivePayer, viewResponse } from './conformance';

describe('cross-runtime conformance', () => {
  it('pins action tags (#523)', () => {
    expect(actionTag('Buy')).toBe(2);
    expect(ACTION_TAGS.CreateMarket).toBe(0);
  });

  it('prefers a versioned view with legacy fallback (#524)', () => {
    expect(viewResponse({ n: 2 }, { n: 1 })).toEqual({ n: 2 });
    expect(viewResponse(null, { n: 1 })).toEqual({ n: 1 });
  });

  it('derives payer from signed auth and rejects mismatch (#529)', () => {
    const addr = 'G' + 'A'.repeat(55);
    expect(derivePayer(addr, addr)).toBe(addr);
    expect(() => derivePayer(addr, 'G' + 'B'.repeat(55))).toThrow();
    expect(() => derivePayer(null, addr)).toThrow();
  });

  it('requires reserve before settlement (#533)', () => {
    expect(allowSettlement(['reserve', 'commit'])).toBe(true);
    expect(allowSettlement(['commit'])).toBe(false);
  });
});
