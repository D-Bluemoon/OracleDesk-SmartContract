import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_MANIPULATION_PARAMS,
  manipulationSignal,
  type OracleRing,
} from "./manipulation.js";
import type { OracleObservation } from "./strategy.js";

function buildRing(
  samples: Array<{ ts: number; priceBps: number }>,
  closeTime: number,
  lastTs = samples[samples.length - 1].ts,
): OracleRing {
  const observations: OracleObservation[] = [];
  let cumulative = 0n;
  for (let i = 0; i < samples.length; i += 1) {
    if (i > 0) {
      const dt = BigInt(samples[i].ts - samples[i - 1].ts);
      cumulative += BigInt(samples[i - 1].priceBps) * dt;
    }
    observations.push({ ts: samples[i].ts, cumulative });
  }
  const last = samples[samples.length - 1];
  if (closeTime > last.ts) {
    cumulative += BigInt(last.priceBps) * BigInt(closeTime - last.ts);
    observations.push({ ts: closeTime, cumulative });
  }
  return {
    observations,
    lastTs,
    lastPriceBps: last.priceBps,
    latestLedger: 1000,
    closeTime,
  };
}

describe("manipulationSignal (#363)", () => {
  it("returns ok for a steady market within threshold", () => {
    const ring = buildRing(
      [
        { ts: 1000, priceBps: 5000 },
        { ts: 1300, priceBps: 5020 },
        { ts: 1600, priceBps: 4990 },
        { ts: 1900, priceBps: 5010 },
      ],
      1960,
    );
    const sig = manipulationSignal(ring, 5020, DEFAULT_MANIPULATION_PARAMS);
    assert.equal(sig.verdict, "ok");
    assert.ok(sig.anchorBps !== null);
    assert.ok(Math.abs(sig.deviationBps) <= sig.thresholdBps);
  });

  it("refuses a fresh spot spike that diverges sharply from TWAP", () => {
    const ring = buildRing(
      [
        { ts: 1000, priceBps: 5000 },
        { ts: 1300, priceBps: 5000 },
        { ts: 1600, priceBps: 5000 },
        { ts: 1900, priceBps: 5800 },
      ],
      1905, // move age = 5s (< minAgeSecs 30s)
    );
    const sig = manipulationSignal(ring, 5800, DEFAULT_MANIPULATION_PARAMS);
    assert.equal(sig.verdict, "refuse");
    assert.equal(sig.moveAgeSecs, 5);
  });

  it("shrinks an aged moderate deviation within 2x threshold", () => {
    const ring = buildRing(
      [
        { ts: 1000, priceBps: 5000 },
        { ts: 1200, priceBps: 5000 },
        { ts: 1400, priceBps: 5000 },
        { ts: 1500, priceBps: 5250 },
      ],
      1600, // move age = 100s (>= 30s), spot 5250 vs ~5083 TWAP (dev ~167bps in (150, 300])
    );
    const sig = manipulationSignal(ring, 5250, DEFAULT_MANIPULATION_PARAMS);
    assert.equal(sig.verdict, "shrink");
    assert.equal(sig.moveAgeSecs, 100);
  });

  it("reports insufficient_history when ring coverage is below minCoverageSecs", () => {
    const ring = buildRing(
      [
        { ts: 1000, priceBps: 5000 },
        { ts: 1100, priceBps: 5010 },
      ],
      1120,
    );
    const sig = manipulationSignal(ring, 5010, DEFAULT_MANIPULATION_PARAMS);
    assert.equal(sig.verdict, "insufficient_history");
    assert.equal(sig.anchorBps, null);
    assert.equal(sig.coverageSecs, 120);
  });
});
