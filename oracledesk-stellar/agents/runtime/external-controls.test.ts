import assert from "node:assert/strict";
import test from "node:test";
import { BackendControlSource, type ControlRow } from "./external-controls.js";
import { memoryLogger } from "./log.js";

const NOW = 1_800_000_000_000;

function source(
  rows: ControlRow[] | Error,
  opts: { failClosed?: boolean; pollMs?: number; scopes?: ("ALL" | "MARKET_MAKER" | "TRADER")[] } = {},
) {
  let queries = 0;
  const src = new BackendControlSource({
    pgUrl: "postgres://unused",
    pollMs: opts.pollMs ?? 5_000,
    scopes: opts.scopes ?? ["MARKET_MAKER", "TRADER", "ALL"],
    failClosed: opts.failClosed ?? true,
    now: () => NOW,
    log: memoryLogger(),
    query: async () => {
      queries++;
      if (rows instanceof Error) throw rows;
      return { rows };
    },
  });
  return { src, queries: () => queries };
}

const row = (scope: string, pausedUntil: Date | string | null = null): ControlRow => ({
  scope,
  paused: true,
  paused_until: pausedUntil,
});

test("an indefinite ALL pause trips persistently (no transient flag)", async () => {
  const { src } = source([row("ALL")]);
  const reason = await src.check();
  assert.equal(reason?.code, "external");
  assert.equal(reason?.transient, undefined);
  assert.match(reason!.detail, /ALL/);
  await src.close();
});

test("the query asks for the runtime's scopes (own rows OR ALL is enforced in SQL)", async () => {
  let params: unknown[] = [];
  const src = new BackendControlSource({
    pgUrl: "postgres://unused",
    pollMs: 5_000,
    scopes: ["TRADER", "TRADER", "ALL"],
    failClosed: true,
    now: () => NOW,
    query: async (_sql, p) => {
      params = p;
      return { rows: [] };
    },
  });
  assert.equal(await src.check(), undefined);
  assert.deepEqual(params, [["TRADER", "ALL"]]);
  await src.close();
});

test("a timed pause is transient: refuses sends but persists nothing", async () => {
  const { src } = source([row("TRADER", new Date(NOW + 60_000))]);
  const reason = await src.check();
  assert.equal(reason?.code, "external");
  assert.equal(reason?.transient, true);
  assert.match(reason!.detail, /until/);
  await src.close();
});

test("an unreadable table fails closed in live mode, ignored in dry-run", async () => {
  const live = source(new Error("connection refused"), { failClosed: true });
  const r1 = await live.src.check();
  assert.equal(r1?.code, "external");
  assert.equal(r1?.transient, true);
  assert.match(r1!.detail, /unavailable/);
  await live.src.close();

  const dry = source(new Error("connection refused"), { failClosed: false });
  assert.equal(await dry.src.check(), undefined);
  await dry.src.close();
});

test("results are cached for the poll interval", async () => {
  const { src, queries } = source([], { pollMs: 5_000 });
  assert.equal(await src.check(), undefined);
  assert.equal(await src.check(), undefined);
  assert.equal(queries(), 1);
  await src.close();
});
