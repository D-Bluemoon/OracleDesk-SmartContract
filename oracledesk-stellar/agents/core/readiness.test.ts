import { test } from "node:test";
import assert from "node:assert/strict";

import {
  evaluateReadiness,
  parseWaivers,
  ReadinessError,
  ROLE_REQUIREMENTS,
  type ReadinessReport,
} from "./readiness.js";

function report(overrides: Partial<ReadinessReport> = {}): ReadinessReport {
  return {
    network: "mainnet",
    mode: "live",
    lease: "file",
    stateStore: "file",
    killFileWritable: true,
    adapters: {
      trader: {
        mode: "live",
        signer: "custom",
        journal: true,
        feePolicy: true,
        feePayerDistinct: true,
        persistentRestoreBudget: true,
        submitScopeEnforced: true,
      },
    },
    riskFailClosed: true,
    dueDiligence: "configured",
    ...overrides,
  };
}

test("dry-run never reports unmet items", () => {
  const { unmet } = evaluateReadiness(
    report({ mode: "dry-run", lease: "none", stateStore: "memory" }),
    ["trader"],
  );
  assert.deepEqual(unmet, []);
});

test("fully configured mainnet live trader is ready", () => {
  const { unmet, waived } = evaluateReadiness(report(), ["trader"]);
  assert.deepEqual(unmet, []);
  assert.deepEqual(waived, []);
});

test("AGENT_LEASE=none is unmet for trader and cannot be waived", () => {
  const { unmet, waived } = evaluateReadiness(
    report({ lease: "none" }),
    ["trader"],
    [{ task: "trader", requirement: "lease" }],
  );
  assert.equal(unmet.length, 1);
  assert.equal(unmet[0].requirement, "lease");
  assert.equal(unmet[0].detail, "cannot be waived");
  assert.deepEqual(waived, []);
  assert.throws(() => new ReadinessError(unmet), /trader:lease/);
});

test("memory state store is unmet for persistent_state roles", () => {
  const { unmet } = evaluateReadiness(report({ stateStore: "memory" }), [
    "trader",
    "watcher",
  ]);
  assert.deepEqual(
    unmet.map((u) => `${u.task}:${u.requirement}`).sort(),
    ["trader:persistent_state", "watcher:persistent_state"],
  );
});

test("watcher-only deployment does not require lease or risk_fail_closed", () => {
  const { unmet } = evaluateReadiness(
    report({
      lease: "none",
      riskFailClosed: false,
      adapters: {},
      dueDiligence: "unavailable",
    }),
    ["watcher"],
  );
  // watcher requires persistent_state, journal, fee_policy, no_raw_secret —
  // all satisfied by the report defaults except adapter checks, which need an
  // adapter entry; with no adapter the per-task checks are skipped here.
  assert.deepEqual(unmet, []);
});

test("missing journal on the adapter is unmet", () => {
  const r = report();
  r.adapters.trader = { ...r.adapters.trader!, journal: false };
  const { unmet } = evaluateReadiness(r, ["trader"]);
  assert.deepEqual(
    unmet.map((u) => u.requirement),
    ["journal"],
  );
});

test("raw secret signer on mainnet is unmet via no_raw_secret", () => {
  const r = report();
  r.adapters.trader = { ...r.adapters.trader!, signer: "secret" };
  const { unmet } = evaluateReadiness(r, ["trader"]);
  assert.ok(unmet.some((u) => u.requirement === "no_raw_secret"));
});

test("valid waiver removes the unmet item and is reported", () => {
  const { unmet, waived } = evaluateReadiness(
    report({ dueDiligence: "unavailable" }),
    ["trader"],
    [{ task: "trader", requirement: "due_diligence_verifier" }],
  );
  assert.deepEqual(unmet, []);
  assert.deepEqual(waived, [
    { task: "trader", requirement: "due_diligence_verifier" },
  ]);
});

test("unwritable kill file directory is unmet for trading roles", () => {
  const { unmet } = evaluateReadiness(report({ killFileWritable: false }), [
    "guard",
  ]);
  assert.deepEqual(
    unmet.map((u) => u.requirement),
    ["kill_switch_writable"],
  );
});

test("parseWaivers accepts task:requirement pairs", () => {
  const { waivers, invalid } = parseWaivers(
    "trader:due_diligence_verifier, watcher:fee_policy",
  );
  assert.deepEqual(waivers, [
    { task: "trader", requirement: "due_diligence_verifier" },
    { task: "watcher", requirement: "fee_policy" },
  ]);
  assert.deepEqual(invalid, []);
});

test("parseWaivers rejects wildcards and unknown requirements", () => {
  const { waivers, invalid } = parseWaivers(
    "*:journal, trader:bogus, :lease, trader:",
  );
  assert.deepEqual(waivers, []);
  assert.deepEqual(invalid.sort(), [
    "*:journal",
    ":lease",
    "trader:",
    "trader:bogus",
  ]);
});

test("role requirement table covers the documented roles", () => {
  for (const role of [
    "maker",
    "trader",
    "inventory",
    "guard",
    "watcher",
    "availability",
  ]) {
    assert.ok(ROLE_REQUIREMENTS[role]?.length);
  }
});
