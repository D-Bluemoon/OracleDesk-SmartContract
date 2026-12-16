import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NoEndpointError,
  parseRpcUrls,
  RpcPool,
  StaleResponseError,
  type HighWaterStore,
  type RpcProbe,
} from "./rpc-pool.js";

const A = "https://rpc-a.example";
const B = "https://rpc-b.example";
const C = "https://rpc-c.example";

function clock(start = 1_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function memoryStore(initial?: number): HighWaterStore & { saved: number[] } {
  const saved: number[] = [];
  let value = initial;
  return {
    saved,
    async load() {
      return value;
    },
    async save(ledger) {
      value = ledger;
      saved.push(ledger);
    },
  };
}

test("parseRpcUrls keeps order, drops duplicates and rejects non-http URLs", () => {
  assert.deepEqual(parseRpcUrls(` ${A}, ${B},${A} `), [A, B]);
  assert.throws(() => parseRpcUrls("ftp://rpc.example"), /http\(s\)/);
  assert.throws(() => parseRpcUrls("not a url"), /not a URL/);
  assert.throws(() => parseRpcUrls(" , "), /at least one/);
});

test("high-water mark only moves forward and stale responses are refused", () => {
  const pool = new RpcPool([A, B], { maxLagLedgers: 1 });
  pool.observe(A, 100);
  assert.equal(pool.highWater(), 100);
  pool.observe(B, 99); // within the allowed lag
  assert.equal(pool.highWater(), 100);
  assert.throws(() => pool.observe(B, 98), StaleResponseError);
  assert.equal(pool.highWater(), 100);
  pool.observe(B, 105);
  assert.equal(pool.highWater(), 105);
});

test("pick prefers a fresh endpoint over a lagging one, then lower latency", () => {
  const pool = new RpcPool([A, B, C], { maxLagLedgers: 1 });
  pool.recordSuccess(A, 10);
  pool.recordSuccess(B, 50);
  pool.recordSuccess(C, 30);
  pool.observe(B, 200);
  pool.observe(C, 200);
  try {
    pool.observe(A, 150);
  } catch (err) {
    assert.ok(err instanceof StaleResponseError);
  }
  // A is fastest but lagging; C is fresh and faster than B.
  assert.equal(pool.pick().url, C);
  assert.equal(pool.pick({ exclude: [C] }).url, B);
});

test("errors penalise the score", () => {
  const pool = new RpcPool([A, B], { errorPenaltyMs: 1_000 });
  pool.recordSuccess(A, 10);
  pool.recordSuccess(B, 100);
  assert.equal(pool.pick().url, A);
  pool.recordFailure(A);
  pool.recordSuccess(A, 10); // back up, but carries an error rate
  assert.equal(pool.pick().url, B);
});

test("a down endpoint is skipped with exponential backoff, then retried", () => {
  const c = clock();
  const pool = new RpcPool([A, B], { backoffBaseMs: 1_000, backoffMaxMs: 3_000, now: c.now });
  pool.recordFailure(A);
  assert.equal(pool.pick().url, B);
  c.advance(1_000);
  assert.equal(pool.pick({ exclude: [B] }).url, A);
  pool.recordFailure(A); // second failure: 2 s
  c.advance(1_999);
  assert.throws(() => pool.pick({ exclude: [B] }), NoEndpointError);
  c.advance(1);
  assert.equal(pool.pick({ exclude: [B] }).url, A);
  pool.recordFailure(A); // third: 4 s, capped at 3 s
  assert.equal(pool.snapshot().find((e) => e.url === A)!.retryAt, c.now() + 3_000);
});

test("high-water mark persists across restarts", async () => {
  const store = memoryStore();
  const first = new RpcPool([A], { store });
  await first.init();
  first.observe(A, 500);
  first.observe(A, 501);
  await first.flush();
  assert.deepEqual(store.saved, [500, 501]);

  const restarted = new RpcPool([A, B], { store, maxLagLedgers: 1 });
  await restarted.init();
  assert.equal(restarted.highWater(), 501);
  // A provider that lags behind what was seen before the restart is refused.
  assert.throws(() => restarted.observe(B, 400), StaleResponseError);
});

test("health probes update ledgers, mark failures and keep laggards reachable", async () => {
  const c = clock();
  const pool = new RpcPool([A, B, C], { now: c.now, maxLagLedgers: 1 });
  const probe: RpcProbe = {
    async probe(url) {
      if (url === A) return { healthy: true, latestLedger: 300, oldestLedger: 10 };
      if (url === B) return { healthy: true, latestLedger: 250, oldestLedger: 10 };
      throw new Error("connection refused");
    },
  };
  await pool.health(probe);
  const byUrl = Object.fromEntries(pool.snapshot().map((e) => [e.url, e]));
  assert.equal(pool.highWater(), 300);
  assert.equal(byUrl[A]!.down, false);
  assert.equal(byUrl[B]!.down, false);
  assert.equal(byUrl[C]!.down, true);
  assert.equal(pool.pick().url, A);
});

test("a session sticks to one endpoint and fails over to an untried one", () => {
  const pool = new RpcPool([A, B, C]);
  const session = pool.session();
  assert.equal(session.url, A);
  assert.equal(session.url, A);
  assert.equal(session.failover(), B);
  assert.equal(session.failover(), C);
  assert.throws(() => session.failover(), NoEndpointError);
});
