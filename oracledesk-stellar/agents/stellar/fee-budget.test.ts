import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStateStore, MemoryStateStore } from "../runtime/state.js";
import { FeeBudget, budgetDay } from "./fee-budget.js";
import { NotSubmittedError } from "./errors.js";

test("FeeBudget reserves, settles, survives FileStateStore reload, and uses UTC days", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "oracledesk-fee-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json");
  const now = () => 1_700_000_000;
  const limits = { trade: 100n, create: 100n, trace: 100n, maintenance: 100n };

  const first = await new FileStateStore(path, { scope: "S", debounceMs: 0 }).load();
  const budget = new FeeBudget(first, limits, now);
  await budget.reserve("trade", "a", 40n);
  assert.equal(budget.used("trade"), 40n);
  budget.settle("a", 7n);
  await first.flush();
  assert.equal(budget.used("trade"), 7n);

  const restarted = await new FileStateStore(path, { scope: "S", debounceMs: 0 }).load();
  const restored = new FeeBudget(restarted, limits, now);
  assert.equal(restored.used("trade"), 7n);

  await assert.rejects(restored.reserve("trade", "b", 94n), (error: unknown) =>
    error instanceof NotSubmittedError && error.message.includes("fee cap"),
  );
  assert.equal(budgetDay(86_400), 1);
});

test("FeeBudget shared by two adapters exhausts one class together", async () => {
  const state = new MemoryStateStore();
  const limits = { trade: 50n, create: 50n, trace: 50n, maintenance: 50n };
  const a = new FeeBudget(state, limits, () => 1_700_000_000);
  const b = new FeeBudget(state, limits, () => 1_700_000_000);
  await a.reserve("trade", "one", 30n);
  await assert.rejects(b.reserve("trade", "two", 21n), NotSubmittedError);
});
