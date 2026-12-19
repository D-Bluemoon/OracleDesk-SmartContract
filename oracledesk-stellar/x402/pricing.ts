// x402/pricing.ts — dynamic trace pricing (#85), corrected and completed by #365.
//
// Tier order matters and is now exhaustive:
//   1. Open and now < close            → open_near_close / open_far
//   2. Open and now >= close            → closed_unresolved (reachable: an
//                                        Open market past close_time is not
//                                        resolved yet, only untradeable)
//   3. Resolved                         → decay schedule, with an optional
//                                        free embargo and an age multiplier
//   4. Void                             → its own schedule entry, defaulting
//                                        to the floor
// A failed market read prices at the *highest* configured tier with a short
// validity, never at a free or floor tier. All amounts are integer stroops.

export interface PricingInputs {
  status: "Open" | "Resolved" | "Void";
  closeTime: number;
  publishedAt: number;
}

export interface PricingSchedule {
  openFar: bigint;
  openNearClose: {
    stroops: bigint;
    windowSecs: number;
  };
  closedUnresolved: bigint;
  resolved: {
    start: bigint;
    halfLifeSecs: number;
    floor: bigint;
    freeAfterSecs?: number;
  };
  /** #365: `Void` markets get their own schedule entry (defaults to the floor). */
  void?: {
    stroops: bigint;
  };
  /** #365: age discount applied before the floor, as [afterSecs, bpsOff] steps. */
  ageDiscountBps?: [number, number][];
}

export interface Quote {
  stroops: bigint;
  tier: string;
  validUntil: number;
}

const SECS = 1_000;

function ageDiscountBps(schedule: PricingSchedule, publishedAt: number, now: number): number {
  const steps = schedule.ageDiscountBps ?? [];
  let bps = 0;
  for (const [afterSecs, off] of steps) {
    if (now >= publishedAt + afterSecs && off > bps) bps = off;
  }
  return bps;
}

function applyDiscount(stroops: bigint, bpsOff: number): bigint {
  if (bpsOff <= 0) return stroops;
  const off = (stroops * BigInt(bpsOff)) / 10_000n;
  return stroops - off;
}

/** The schedule's highest configured price: the fail-closed fallback tier. */
export function highestTierStroops(schedule: PricingSchedule): { stroops: bigint; tier: string } {
  const candidates: [bigint, string][] = [
    [schedule.openFar, "open_far"],
    [schedule.openNearClose.stroops, "open_near_close"],
    [schedule.closedUnresolved, "closed_unresolved"],
    [schedule.resolved.start, "resolved"],
    [schedule.void?.stroops ?? 0n, "void"],
  ];
  return candidates.reduce((best, c) => (c[0] > best.stroops ? { stroops: c[0], tier: c[1] } : best), { stroops: 0n, tier: "open_far" });
}

export function priceTrace(
  inputs: PricingInputs,
  schedule: PricingSchedule,
  now: number,
): Quote {
  const now_s = Math.floor(now / SECS);
  const close_s = Math.floor(inputs.closeTime / SECS);
  const pub_s = Math.floor(inputs.publishedAt / SECS);

  if (inputs.status === "Open") {
    const window = schedule.openNearClose.windowSecs;
    const untilClose = close_s - now_s;
    if (untilClose > 0 && untilClose <= window) {
      return {
        stroops: schedule.openNearClose.stroops,
        tier: "open_near_close",
        validUntil: (close_s + 1) * SECS,
      };
    }
    if (untilClose <= 0) {
      // Reachable #365: Open past close_time, not yet resolved.
      return {
        stroops: schedule.closedUnresolved,
        tier: "closed_unresolved",
        validUntil: (now_s + 60) * SECS,
      };
    }
    return {
      stroops: schedule.openFar,
      tier: "open_far",
      validUntil: (close_s - window) * SECS,
    };
  }

  if (inputs.status === "Resolved") {
    const sinceClose = Math.max(0, now_s - close_s);
    const embargo = schedule.resolved.freeAfterSecs ?? 0;
    if (embargo > 0 && sinceClose >= embargo) {
      return {
        stroops: 0n,
        tier: "free_post_embargo",
        validUntil: (close_s + embargo) * SECS,
      };
    }
    const halfLife = Math.max(1, schedule.resolved.halfLifeSecs);
    const steps = Math.floor(sinceClose / halfLife);
    const decayed = schedule.resolved.start >> BigInt(steps);
    const aged = applyDiscount(decayed, ageDiscountBps(schedule, pub_s, now_s));
    const price = aged < schedule.resolved.floor ? schedule.resolved.floor : aged;
    let validUntil = (close_s + (steps + 1) * halfLife) * SECS;
    if (embargo > 0) validUntil = Math.min(validUntil, (close_s + embargo) * SECS);
    return { stroops: price, tier: "resolved", validUntil };
  }

  // Void: its own schedule entry (#365), defaulting to the floor.
  return {
    stroops: schedule.void?.stroops ?? schedule.resolved.floor,
    tier: "void",
    validUntil: (now_s + 60) * SECS,
  };
}

export interface MarketStateReader {
  get_market(args: {
    market_id: bigint;
  }): Promise<{
    result: {
      status: { tag: string };
      close_time: bigint;
    };
  }>;
}

interface CachedMarket {
  status: string;
  closeTime: bigint;
}

/**
 * Prices traces per market state, caching market reads **per ledger
 * sequence** (#365): a status change is only ever observed from a newer
 * ledger, so a cache keyed by `(marketId, ledgerSequence)` can never serve a
 * pre-resolution price for a post-resolution read. When the caller cannot
 * supply a ledger sequence (RPC failure), the engine falls back to a short
 * 5 s wall-clock TTL instead of caching across a possible status change.
 */
export class PricingEngine {
  private readonly marketCache = new Map<string, { entry: CachedMarket; ledger?: number; cachedAt: number }>();
  private readonly publishedCache = new Map<string, number>();

  constructor(
    private marketReader: MarketStateReader,
    private schedule: PricingSchedule,
  ) {}

  async getPrice(
    traceId: string,
    marketId: bigint,
    publishedAt: number,
    ledgerSequence?: number,
  ): Promise<Quote> {
    const market = await this.getMarketState(marketId, ledgerSequence);
    const published = this.publishedAtFor(traceId, publishedAt);
    if (market.status === "__unavailable__") {
      const highest = highestTierStroops(this.schedule);
      return { stroops: highest.stroops, tier: `unavailable:${highest.tier}`, validUntil: Date.now() + 5_000 };
    }
    return priceTrace(
      {
        status: market.status === "Open" ? "Open" : market.status === "Resolved" ? "Resolved" : "Void",
        closeTime: Number(market.closeTime) * SECS,
        publishedAt: published * SECS,
      },
      this.schedule,
      Date.now(),
    );
  }

  private publishedAtFor(traceId: string, fallback: number): number {
    // `published_at` is immutable per trace id, so it caches forever.
    const known = this.publishedCache.get(traceId);
    if (known !== undefined) return known;
    this.publishedCache.set(traceId, fallback);
    return fallback;
  }

  private async getMarketState(marketId: bigint, ledgerSequence?: number): Promise<CachedMarket> {
    const key = marketId.toString();
    const cached = this.marketCache.get(key);
    if (cached) {
      if (ledgerSequence !== undefined && cached.ledger === ledgerSequence) return cached.entry;
      if (ledgerSequence === undefined && Date.now() - cached.cachedAt < 5_000) return cached.entry;
    }
    try {
      const result = await this.marketReader.get_market({ market_id: marketId });
      const entry: CachedMarket = {
        status: result.result.status.tag,
        closeTime: result.result.close_time,
      };
      this.marketCache.set(key, { entry, ledger: ledgerSequence, cachedAt: Date.now() });
      return entry;
    } catch {
      // Fail closed (#365): mark the read unavailable; `getPrice` then prices
      // at the highest configured tier with a short validity.
      return { status: "__unavailable__", closeTime: BigInt(Math.floor(Date.now() / SECS)) };
    }
  }

  clearCache() {
    this.marketCache.clear();
    this.publishedCache.clear();
  }
}

/**
 * Formats a stroops amount to decimal USDC string (7 decimals).
 */
export function stroopsToDecimal(stroops: bigint): string {
  const str = stroops.toString();
  const padded = str.padStart(8, "0");
  const integer = padded.slice(0, -7) || "0";
  const fractional = padded.slice(-7);
  const trimmed = fractional.replace(/0+$/, "");
  return trimmed ? `${integer}.${trimmed}` : integer;
}

/** Loads `X402_PRICE_SCHEDULE_JSON` and validates it at startup (#365). */
export function loadScheduleFromEnv(env: NodeJS.ProcessEnv, fallbackStroops: bigint): PricingSchedule {
  const raw = env.X402_PRICE_SCHEDULE_JSON;
  const base: PricingSchedule = {
    openFar: fallbackStroops,
    openNearClose: { stroops: fallbackStroops * 2n, windowSecs: 3_600 },
    closedUnresolved: fallbackStroops,
    resolved: { start: fallbackStroops * 2n, halfLifeSecs: 86_400, floor: fallbackStroops / 10n },
    void: { stroops: fallbackStroops / 10n },
    ageDiscountBps: [[86_400, 1_000], [7 * 86_400, 3_000]],
  };
  if (!raw) return base;
  let parsed: Partial<PricingSchedule>;
  try {
    parsed = JSON.parse(raw) as Partial<PricingSchedule>;
  } catch (e) {
    throw new Error(`X402_PRICE_SCHEDULE_JSON is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  const bad = (v: unknown) => typeof v !== "bigint" && typeof v !== "number" || Number(v) > Number.MAX_SAFE_INTEGER;
  for (const [k, v] of Object.entries(parsed)) {
    if (v === undefined) continue;
    if (k.endsWith("roops") || k === "openFar" || k === "closedUnresolved") {
      if (bad(v)) throw new Error(`X402_PRICE_SCHEDULE_JSON: ${k} must be a safe integer stroops value`);
    }
  }
  return { ...base, ...parsed } as PricingSchedule;
}
