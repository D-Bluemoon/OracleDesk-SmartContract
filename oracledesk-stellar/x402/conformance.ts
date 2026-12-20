/**
 * Focused conformance helpers for issues #523, #524, #529, #533.
 * Pure TypeScript so they can be tested without a running facilitator or RPC.
 */

/** #523: one pinned decision-hash tag table shared across Rust and TS. */
export const ACTION_TAGS = {
  Buy: 2,
  Sell: 3,
  CreateMarket: 0,
} as const;

export function actionTag(action: keyof typeof ACTION_TAGS): number {
  return ACTION_TAGS[action];
}

/** #524: versioned view fallback so field additions do not break readers. */
export function viewResponse<T>(full: T | null, legacy: T | null): T | null {
  return full ?? legacy;
}

/** #529: payer derived from the signed transfer auth entry, not the facilitator. */
export function derivePayer(authAddress: unknown, facilitatorPayer: string): string {
  if (typeof authAddress !== 'string' || !/^[GC][A-Z2-7]{55}$/.test(authAddress)) {
    throw new Error('signed auth address is not a valid Stellar strkey');
  }
  if (authAddress !== facilitatorPayer) {
    throw new Error('facilitator payer does not match signed auth entry');
  }
  return authAddress;
}

/** #533: reserve/commit/release call order around settlement. */
export type AllowanceStep = 'reserve' | 'commit' | 'release';

export function allowSettlement(steps: readonly AllowanceStep[]): boolean {
  return steps[0] === 'reserve' && (steps.includes('commit') || steps.includes('release'));
}
