/**
 * On-chain TWAP manipulation detector for the trader (#363).
 *
 * Compares a market's spot YES price against TWAPs computed over market-core's
 * 16-slot observation ring, measures realised volatility across ring intervals
 * and the age of the last price move, and classifies each candidate as
 * `ok`, `shrink`, `refuse`, or `insufficient_history`.
 */
import { twapFromObservations, type OracleObservation } from "./strategy.js";

export interface OracleRing {
  /** Chronologically ordered observations including the extrapolated live edge. */
  observations: OracleObservation[];
  /** Timestamp (unix seconds) of the most recent on-chain trade/update. */
  lastTs: number;
  /** Most recent recorded YES price in bps. */
  lastPriceBps: number;
  /** Ledger sequence at which the ring was read. */
  latestLedger: number;
  /** Ledger close time (unix seconds) of `latestLedger` (never wall clock). */
  closeTime: number;
}

export interface ManipulationParams {
  windowsSecs: number[];
  kSigma: number;
  minDevBps: number;
  maxDevBps: number;
  minAgeSecs: number;
  minCoverageSecs: number;
}

export type ManipulationVerdict = "ok" | "shrink" | "refuse" | "insufficient_history";

export interface ManipulationSignal {
  spotBps: number;
  twapBps: Record<number, number | null>;
  anchorBps: number | null;
  deviationBps: number;
  sigmaBps: number;
  thresholdBps: number;
  moveAgeSecs: number;
  coverageSecs: number;
  verdict: ManipulationVerdict;
  reason: string;
}

export const DEFAULT_MANIPULATION_PARAMS: ManipulationParams = {
  windowsSecs: [300, 1800],
  kSigma: 2.5,
  minDevBps: 150,
  maxDevBps: 1500,
  minAgeSecs: 30,
  minCoverageSecs: 300,
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Realised volatility (bps) of per-interval average prices across the
 * historical ring intervals (excluding the latest live-edge jump so a fresh
 * manipulation spike cannot inflate its own threshold).
 */
function computeRealisedSigmaBps(observations: OracleObservation[]): number {
  const intervalPrices: number[] = [];
  const limit = observations.length > 2 ? observations.length - 1 : observations.length;
  for (let i = 1; i < limit; i += 1) {
    const dt = observations[i].ts - observations[i - 1].ts;
    if (dt <= 0) continue;
    const avg = Number((observations[i].cumulative - observations[i - 1].cumulative) / BigInt(dt));
    intervalPrices.push(avg);
  }
  if (intervalPrices.length < 2) return 0;

  const diffs: number[] = [];
  for (let i = 1; i < intervalPrices.length; i += 1) {
    diffs.push(intervalPrices[i] - intervalPrices[i - 1]);
  }
  const mean = diffs.reduce((acc, x) => acc + x, 0) / diffs.length;
  const variance =
    diffs.reduce((acc, x) => acc + (x - mean) * (x - mean), 0) / diffs.length;
  return Math.round(Math.sqrt(variance));
}

export function manipulationSignal(
  ring: OracleRing,
  spotBps: number,
  params: ManipulationParams = DEFAULT_MANIPULATION_PARAMS,
): ManipulationSignal {
  const obs = ring.observations.filter((o) => o && Number.isFinite(o.ts));
  const coverageSecs =
    obs.length >= 2 ? Math.max(0, obs[obs.length - 1].ts - obs[0].ts) : 0;
  const moveAgeSecs = Math.max(0, ring.closeTime - ring.lastTs);

  const sortedWindows = [...params.windowsSecs].sort((a, b) => a - b);
  const twapBps: Record<number, number | null> = {};
  let anchorBps: number | null = null;

  for (const w of sortedWindows) {
    if (w < params.minCoverageSecs || coverageSecs < w) {
      twapBps[w] = null;
      continue;
    }
    try {
      const twap = twapFromObservations(obs, w);
      twapBps[w] = twap;
      anchorBps = twap; // longest covered window wins
    } catch {
      twapBps[w] = null;
    }
  }

  const sigmaBps = computeRealisedSigmaBps(obs);
  const thresholdBps = clamp(
    Math.round(params.kSigma * sigmaBps),
    params.minDevBps,
    params.maxDevBps,
  );

  if (anchorBps === null || coverageSecs < params.minCoverageSecs) {
    return {
      spotBps,
      twapBps,
      anchorBps: null,
      deviationBps: 0,
      sigmaBps,
      thresholdBps,
      moveAgeSecs,
      coverageSecs,
      verdict: "insufficient_history",
      reason: `ring coverage ${coverageSecs}s is below minimum ${params.minCoverageSecs}s`,
    };
  }

  const deviationBps = spotBps - anchorBps;
  const absDev = Math.abs(deviationBps);

  if (absDev <= thresholdBps) {
    return {
      spotBps,
      twapBps,
      anchorBps,
      deviationBps,
      sigmaBps,
      thresholdBps,
      moveAgeSecs,
      coverageSecs,
      verdict: "ok",
      reason: `spot ${spotBps}bps within ${thresholdBps}bps of TWAP anchor ${anchorBps}bps`,
    };
  }

  if (absDev <= thresholdBps * 2 && moveAgeSecs >= params.minAgeSecs) {
    return {
      spotBps,
      twapBps,
      anchorBps,
      deviationBps,
      sigmaBps,
      thresholdBps,
      moveAgeSecs,
      coverageSecs,
      verdict: "shrink",
      reason: `spot deviates ${absDev}bps (> ${thresholdBps}bps) from TWAP ${anchorBps}bps with move age ${moveAgeSecs}s`,
    };
  }

  return {
    spotBps,
    twapBps,
    anchorBps,
    deviationBps,
    sigmaBps,
    thresholdBps,
    moveAgeSecs,
    coverageSecs,
    verdict: "refuse",
    reason: `spot deviates ${absDev}bps from TWAP ${anchorBps}bps (move age ${moveAgeSecs}s, threshold ${thresholdBps}bps)`,
  };
}
