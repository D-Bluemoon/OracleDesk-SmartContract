import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayPool } from "./gateway-pool.js";
import {
  DiskStore,
  fetchVerified,
  GatewaysExhaustedError,
  MemoryLruStore,
  readBounded,
  TraceTooLargeError,
  VerifiedTraceCache,
  type FetchVerifiedOptions,
  type TraceMetrics,
} from "./trace-cache.js";

const A = "https://a.example/ipfs";
const B = "https://b.example/ipfs";
const good = Buffer.from('{"reason":"good"}');
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const hash = sha(good);

const poolOf = (gateways: string[], clock?: () => number) =>
  new GatewayPool({ gateways, failureThreshold: 2, openMs: 1000, halfOpenProbes: 1 }, clock);

/** Ignores its signal unless told otherwise, like a misbehaving transport. */
const hang = () => new Promise<Response>(() => {});

function options(
  pool: GatewayPool,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  overrides: Partial<FetchVerifiedOptions> = {},
): FetchVerifiedOptions {
  return {
    cid: "bafygood", expectedHash: hash, pool, fetchImpl: fetchImpl as typeof fetch,
    maxBytes: 1024, timeoutMs: 1000, deadlineMs: 2000, hedgeDelayMs: 10, ...overrides,
  };
}

function recorder() {
  const events: string[] = [];
  const metrics: TraceMetrics = {
    cacheHit: (tier) => events.push(`hit:${tier}`),
    cacheMiss: () => events.push("miss"),
    poisoned: (tier) => events.push(`poisoned:${tier}`),
    gateway: (i, outcome) => events.push(`${i}:${outcome}`),
  };
  return { events, metrics };
}

function tempDir(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "trace-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const activeTimers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;

// ── readBounded ───────────────────────────────────────────────────────────

test("readBounded aborts at maxBytes+1 for a chunked body", async () => {
  let pulled = 0;
  let cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull(c) { pulled++; c.enqueue(new Uint8Array(10)); },
    cancel() { cancelled = true; },
  });
  const controller = new AbortController();
  await assert.rejects(readBounded(new Response(endless), 29, controller), TraceTooLargeError);
  assert.ok(controller.signal.reason instanceof TraceTooLargeError);
  assert.ok(cancelled);
  assert.ok(pulled <= 5, `read ${pulled} chunks`);
});

test("readBounded ignores a lying content-length and accepts exactly maxBytes", async () => {
  const lying = new Response(new Uint8Array(30), { headers: { "content-length": "5" } });
  await assert.rejects(readBounded(lying, 29, new AbortController()), TraceTooLargeError);
  const exact = new Response(new Uint8Array(30).fill(7));
  assert.deepEqual(await readBounded(exact, 30, new AbortController()), new Uint8Array(30).fill(7));
});

test("readBounded rejects an oversized or non-numeric content-length", async () => {
  const declared = (value: string) => new Response("x", { headers: { "content-length": value } });
  await assert.rejects(readBounded(declared("31"), 30, new AbortController()), TraceTooLargeError);
  const controller = new AbortController();
  await assert.rejects(readBounded(declared("12abc"), 30, controller), /content-length/);
  assert.ok(controller.signal.aborted);
});

// ── fetchVerified ─────────────────────────────────────────────────────────

test("fetchVerified succeeds when the first gateway fails fast and the second is slow", async () => {
  const before = activeTimers();
  const bytes = await fetchVerified(options(poolOf([A, B]), async (url) => {
    if (url.startsWith(A)) return new Response("", { status: 500 });
    await new Promise((r) => setTimeout(r, 50));
    return new Response(good);
  }));
  assert.deepEqual(Buffer.from(bytes), good);
  assert.equal(activeTimers(), before);
});

test("a failure starts the next gateway without waiting for the hedge delay", async () => {
  const start = Date.now();
  await fetchVerified(options(poolOf([A, B]), async (url) =>
    url.startsWith(A) ? new Response("", { status: 500 }) : new Response(good),
  { hedgeDelayMs: 1500 }));
  assert.ok(Date.now() - start < 1000);
});

test("a fast first gateway is the only one asked", async () => {
  const urls: string[] = [];
  await fetchVerified(options(poolOf([A, B]), async (url) => {
    urls.push(url);
    return new Response(good);
  }));
  assert.deepEqual(urls, [`${A}/bafygood`]);
});

test("a slow gateway is hedged, then aborted without counting as a failure", async () => {
  let aborted = false;
  const pool = poolOf([A, B]);
  await fetchVerified(options(pool, async (url, init) => {
    if (url.startsWith(B)) return new Response(good);
    init.signal!.addEventListener("abort", () => { aborted = true; });
    return hang();
  }));
  assert.ok(aborted);
  assert.equal(pool.state(A), "closed");
  assert.deepEqual(pool.ordered(), [B, A], "the beaten gateway ranks slower");
});

test("a mismatching gateway is skipped and its breaker opens", async () => {
  const pool = poolOf([A, B]);
  const { events, metrics } = recorder();
  const bytes = await fetchVerified(options(pool, async (url) =>
    new Response(url.startsWith(A) ? "<html>error page</html>" : good), { metrics }));
  assert.equal(sha(bytes), hash);
  assert.equal(pool.state(A), "open");
  assert.deepEqual(pool.ordered(), [B]);
  assert.deepEqual(events, ["0:mismatch", "1:ok"]);
});

test("all gateways open still attempts every gateway", async () => {
  const pool = poolOf([A, B]);
  for (const g of [A, B]) pool.failure(g, "mismatch");
  const tried: string[] = [];
  await assert.rejects(
    fetchVerified(options(pool, async (url) => {
      tried.push(url);
      return new Response("", { status: 503 });
    })),
    (e: GatewaysExhaustedError) => {
      assert.ok(e instanceof GatewaysExhaustedError);
      assert.deepEqual([...e.failures], [["0", "http"], ["1", "http"]]);
      assert.doesNotMatch(e.message, /example/, "no gateway URLs in errors");
      return true;
    },
  );
  assert.deepEqual(tried, [`${A}/bafygood`, `${B}/bafygood`]);
});

test("timeouts and caller cancellation end the call, clear timers and differ in blame", async () => {
  const before = activeTimers();
  const pool = poolOf([A]);
  await assert.rejects(
    fetchVerified(options(pool, hang, { timeoutMs: 20 })),
    (e: GatewaysExhaustedError) => e.commonReason === "timeout",
  );
  await assert.rejects(
    fetchVerified(options(poolOf([A, B]), hang, { deadlineMs: 20, hedgeDelayMs: 500 })),
    (e: GatewaysExhaustedError) => e.commonReason === "timeout",
  );
  const fresh = poolOf([A]);
  const controller = new AbortController();
  const reason = new Error("client left");
  const pending = fetchVerified(options(fresh, hang, { signal: controller.signal }));
  setTimeout(() => controller.abort(reason), 10);
  await assert.rejects(pending, (e) => e === reason);
  fresh.failure(A, "http");
  assert.equal(fresh.state(A), "closed", "the cancelled call recorded no failure");
  assert.equal(activeTimers(), before);
});

test("an oversized trace is reported as such when every gateway agrees", async () => {
  await assert.rejects(
    fetchVerified(options(poolOf([A, B]), async () => new Response(new Uint8Array(2000)))),
    TraceTooLargeError,
  );
});

test("unsupported locators are rejected before any network call", async () => {
  for (const cid of ["https://evil.example/x", "ipns://name", "local://secret", "fixture", "",
    "ipfs://../admin", "bafygood/../../admin", "bafygood?x=1", "Qm#frag"])
    await assert.rejects(
      fetchVerified(options(poolOf([A]), async () => assert.fail(`fetched for ${cid}`), { cid })),
      GatewaysExhaustedError,
    );
});

test("redirects stay within the scheme and stop after three", async () => {
  const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
  const urls: string[] = [];
  const bytes = await fetchVerified(options(poolOf([A]), async (url) => {
    urls.push(url);
    return urls.length <= 3 ? redirect(`/hop${urls.length}`) : new Response(good);
  }));
  assert.equal(sha(bytes), hash);
  assert.equal(urls.at(-1), "https://a.example/hop3");
  let calls = 0;
  await assert.rejects(fetchVerified(options(poolOf([A]), async () => { calls++; return redirect("/again"); })));
  assert.equal(calls, 4);
  calls = 0;
  await assert.rejects(
    fetchVerified(options(poolOf([A]), async () => { calls++; return redirect("http://a.example/x"); })));
  assert.equal(calls, 1);
});

// ── GatewayPool ───────────────────────────────────────────────────────────

test("a breaker opens at the threshold, half-opens after openMs, and closes on success", () => {
  let now = 0;
  const pool = poolOf([A, B], () => now);
  pool.failure(A, "http");
  pool.success(A, 5);
  pool.failure(A, "http");
  assert.equal(pool.state(A), "closed", "failures must be consecutive");
  pool.failure(A, "timeout");
  assert.equal(pool.state(A), "open");
  now = 1000;
  assert.equal(pool.state(A), "half-open");
  assert.deepEqual(pool.ordered(), [B, A]);
  pool.failure(A, "http");
  assert.equal(pool.state(A), "open", "a failed probe reopens");
  now = 2000;
  pool.success(A, 5);
  assert.equal(pool.state(A), "closed");
});

test("bad gateway settings are refused without echoing the URL", () => {
  assert.throws(() => poolOf([]));
  assert.throws(() => poolOf(["ftp://token@x"]), (e: Error) => !e.message.includes("token"));
  assert.throws(() => new GatewayPool({ gateways: [A], failureThreshold: NaN, openMs: 1, halfOpenProbes: 1 }));
});

// ── VerifiedTraceCache ────────────────────────────────────────────────────

test("single-flight: N concurrent gets make 1 fetch, and one caller leaving does not stop it", async () => {
  const cache = new VerifiedTraceCache([new MemoryLruStore(1024)]);
  let loads = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const load = async () => { loads++; await gate; return new Uint8Array(good); };
  const leaver = new AbortController();
  const left = cache.get(hash, { source: "c", load, signal: leaver.signal });
  const rest = [1, 2, 3].map(() => cache.get(hash.toUpperCase(), { source: "c", load }));
  leaver.abort(new Error("left"));
  await assert.rejects(left, /left/);
  release();
  for (const bytes of await Promise.all(rest)) assert.equal(sha(bytes), hash);
  assert.equal(loads, 1);
  assert.equal(sha((await cache.get(hash))!), hash);
});

test("a failed load is remembered briefly, and only for its own locator", async () => {
  let now = 0;
  const cache = new VerifiedTraceCache([new MemoryLruStore(1024)], undefined, () => now);
  let loads = 0;
  const dead = { source: "dead", load: async () => { loads++; throw new TraceTooLargeError(1); } };
  await assert.rejects(cache.get(hash, dead), TraceTooLargeError);
  await assert.rejects(cache.get(hash, dead), TraceTooLargeError);
  assert.equal(loads, 1);
  now = 5000;
  await assert.rejects(cache.get(hash, dead), TraceTooLargeError);
  assert.equal(loads, 2);
  // Another trace with the same hash and a working CID is unaffected.
  assert.equal(sha(await cache.get(hash, { source: "live", load: async () => good })), hash);
});

test("unverified bytes are never cached", async () => {
  const memory = new MemoryLruStore(1024);
  const cache = new VerifiedTraceCache([memory]);
  await assert.rejects(cache.putVerified(hash, Buffer.from("forged")));
  await assert.rejects(cache.get(hash, { source: "c", load: async () => Buffer.from("forged") }));
  assert.equal(memory.getStats().size, 0);
});

test("the memory LRU byte bound holds and oversized entries are refused", async () => {
  const store = new MemoryLruStore(40);
  for (const key of ["a", "b", "c", "d"]) await store.set(key, new Uint8Array(10));
  await store.get("a");
  await store.set("e", new Uint8Array(10));
  assert.deepEqual(store.getStats(), { size: 4, totalBytes: 40 });
  assert.ok(await store.get("a"), "recently used entries stay");
  assert.equal(await store.get("b"), undefined);
  await store.set("big", new Uint8Array(11));
  assert.equal(await store.get("big"), undefined);
  assert.throws(() => new MemoryLruStore(NaN));
});

// ── DiskStore ─────────────────────────────────────────────────────────────

test("disk entries survive a restart, keep private modes and refill memory", async (t) => {
  const dir = join(tempDir(t), "cache");
  await new VerifiedTraceCache([new DiskStore(dir, 4096)]).putVerified(hash, good);
  assert.deepEqual(readdirSync(dir), [`${hash}.trace`]);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, `${hash}.trace`)).mode & 0o777, 0o600);
  const { events, metrics } = recorder();
  const cache = new VerifiedTraceCache([new MemoryLruStore(1024), new DiskStore(dir, 4096)], metrics);
  assert.deepEqual(Buffer.from((await cache.get(hash))!), good);
  await cache.get(hash);
  assert.deepEqual(events, ["hit:disk", "hit:memory"]);
});

test("a poisoned disk entry is detected and evicted", async (t) => {
  const dir = tempDir(t);
  const file = join(dir, `${hash}.trace`);
  writeFileSync(file, '{"reason":"evil"}');
  const { events, metrics } = recorder();
  const cache = new VerifiedTraceCache([new DiskStore(dir, 4096)], metrics);
  assert.equal(await cache.get(hash), undefined);
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(events, ["poisoned:disk", "miss"]);
  // A read-through replaces it with verified bytes.
  writeFileSync(file, '{"reason":"evil"}');
  await cache.get(hash, { source: "c", load: async () => good });
  assert.deepEqual(readFileSync(file), good);
});

test("the atomic write survives a simulated crash", async (t) => {
  const dir = tempDir(t);
  const temp = `${hash}.trace.0b0f5c1e-0000-4000-8000-000000000000.tmp`;
  writeFileSync(join(dir, temp), good.subarray(0, 5));
  writeFileSync(join(dir, "README"), "not ours");
  const store = new DiskStore(dir, 4096);
  assert.deepEqual(readdirSync(dir), ["README"]);
  assert.equal(await store.get(hash), undefined);
});

test("the disk byte bound holds across a restart, dropping the least recently used", async (t) => {
  const dir = tempDir(t);
  const keys = [1, 2, 3, 4, 5].map((n) => sha(Buffer.from([n])));
  keys.forEach((key, i) => {
    writeFileSync(join(dir, `${key}.trace`), new Uint8Array(10));
    utimesSync(join(dir, `${key}.trace`), 1000 - i, 1);
  });
  const store = new DiskStore(dir, 40);
  assert.equal(await store.get(keys[4]!), undefined);
  assert.equal(readdirSync(dir).length, 4);
  await store.get(keys[3]!);
  await store.set(hash, new Uint8Array(10));
  assert.equal(await store.get(keys[2]!), undefined);
  assert.ok(await store.get(keys[3]!));
});

test("a broken cache volume does not stop loads", async (t) => {
  const dir = join(tempDir(t), "gone");
  const cache = new VerifiedTraceCache([new DiskStore(dir, 4096)]);
  rmSync(dir, { recursive: true });
  assert.equal(sha(await cache.get(hash, { source: "c", load: async () => good })), hash);
});
