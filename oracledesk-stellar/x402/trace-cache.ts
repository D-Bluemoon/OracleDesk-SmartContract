/**
 * Verified trace bytes: content-addressed cache and gateway fetch (#81, #350).
 *
 * The cache key is the registry `trace_hash`, so an entry can never be stale
 * and replicas need no coordination. Only bytes whose SHA-256 equals the key
 * are stored, and persistent tiers are verified again on every read.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { GatewayFailure, GatewayPool } from "./gateway-pool.js";
import { gatewayUrl, parseTraceLocator, verifyTraceHash } from "./trace-verification.js";

const HASH_RE = /^[0-9a-f]{64}$/;

function normalizeKey(hash: string): string {
  const key = hash.toLowerCase().replace(/^0x/, "");
  if (!HASH_RE.test(key)) throw new Error("Trace hash must be 32 bytes of hex");
  return key;
}

// ── Errors ────────────────────────────────────────────────────────────────

export class TraceTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`Trace exceeds ${maxBytes} bytes`);
    this.name = "TraceTooLargeError";
  }
}

/** Every gateway failed. `failures` maps a gateway's position to its reason. */
export class GatewaysExhaustedError extends Error {
  constructor(readonly failures: Map<string, string>) {
    super(`No gateway served the trace (${[...failures].map((f) => f.join(": ")).join(", ")})`);
    this.name = "GatewaysExhaustedError";
  }

  /** The reason all gateways share, if they share one. */
  get commonReason(): string | undefined {
    const reasons = new Set(this.failures.values());
    return reasons.size === 1 ? [...reasons][0] : undefined;
  }
}

class HashMismatchError extends Error {}

// ── Metrics ───────────────────────────────────────────────────────────────

/** `gateway` is the configured position, never a URL. */
export interface TraceMetrics {
  cacheHit(tier: string): void;
  cacheMiss(): void;
  poisoned(tier: string): void;
  gateway(gateway: number, outcome: "ok" | GatewayFailure, ms: number): void;
}

const noMetrics: TraceMetrics = {
  cacheHit() {},
  cacheMiss() {},
  poisoned() {},
  gateway() {},
};

// ── Stores ────────────────────────────────────────────────────────────────

export interface CacheStore {
  readonly name: string;
  /** True when entries outlive the process, so reads must be verified. */
  readonly persistent: boolean;
  get(hash: string): Promise<Uint8Array | undefined>;
  set(hash: string, bytes: Uint8Array): Promise<void>;
  delete(hash: string): Promise<void>;
}

/** Byte-bounded LRU bookkeeping; a Map iterates in insertion order. */
class LruIndex<T> {
  private readonly entries = new Map<string, { size: number; value: T }>();
  totalBytes = 0;

  constructor(readonly maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)
      throw new Error("Cache size must be a positive integer");
  }

  get size() {
    return this.entries.size;
  }

  /** One entry may use at most a quarter of the budget. */
  accepts(size: number): boolean {
    return size <= this.maxBytes / 4;
  }

  touch(hash: string): T | undefined {
    const entry = this.entries.get(hash);
    if (!entry) return undefined;
    this.entries.delete(hash);
    this.entries.set(hash, entry);
    return entry.value;
  }

  /** Adds an entry and returns the hashes evicted to make room. */
  add(hash: string, size: number, value: T): string[] {
    this.remove(hash);
    this.entries.set(hash, { size, value });
    this.totalBytes += size;
    const evicted: string[] = [];
    for (const oldest of this.entries.keys()) {
      if (this.totalBytes <= this.maxBytes) break;
      this.remove(oldest);
      evicted.push(oldest);
    }
    return evicted;
  }

  remove(hash: string): void {
    this.totalBytes -= this.entries.get(hash)?.size ?? 0;
    this.entries.delete(hash);
  }
}

export class MemoryLruStore implements CacheStore {
  readonly name = "memory";
  readonly persistent = false;
  private readonly lru: LruIndex<Uint8Array>;

  constructor(maxBytes: number) {
    this.lru = new LruIndex(maxBytes);
  }

  async get(hash: string) {
    return this.lru.touch(hash);
  }

  async set(hash: string, bytes: Uint8Array) {
    if (this.lru.accepts(bytes.length)) this.lru.add(hash, bytes.length, bytes);
  }

  async delete(hash: string) {
    this.lru.remove(hash);
  }

  getStats() {
    return { size: this.lru.size, totalBytes: this.lru.totalBytes };
  }
}

/**
 * One `<hash>.trace` file per entry, written to a temp file and renamed, so a
 * reader sees a whole entry or none. Replicas may share the directory: a file
 * another replica wrote or removed is picked up on read. Each replica applies
 * `maxBytes` to the entries it has seen.
 */
export class DiskStore implements CacheStore {
  readonly name = "disk";
  readonly persistent = true;
  private readonly lru: LruIndex<true>;

  constructor(
    private readonly dir: string,
    maxBytes: number,
  ) {
    this.lru = new LruIndex(maxBytes);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const found: { hash: string; size: number; usedAt: number }[] = [];
    for (const file of readdirSync(dir)) {
      const [, hash, temp] = /^([0-9a-f]{64})\.trace(\.[0-9a-f-]+\.tmp)?$/.exec(file) ?? [];
      if (!hash) continue;
      // Left by a crash mid-write. If it belongs to a live replica, that
      // replica's rename fails and it only misses one cache write.
      if (temp) {
        rmSync(join(dir, file), { force: true });
        continue;
      }
      const s = statSync(join(dir, file), { throwIfNoEntry: false });
      if (s) found.push({ hash, size: s.size, usedAt: s.atimeMs });
    }
    found.sort((a, b) => a.usedAt - b.usedAt);
    for (const { hash, size } of found)
      for (const evicted of this.lru.add(hash, size, true))
        rmSync(this.path(evicted), { force: true });
  }

  async get(hash: string) {
    const path = this.path(hash);
    try {
      // Checked before reading: the file may not be one of ours.
      const { size, mtime } = await stat(path);
      if (!this.lru.accepts(size)) {
        await this.delete(hash);
        return undefined;
      }
      const bytes = await readFile(path);
      if (!this.lru.touch(hash)) await this.evict(this.lru.add(hash, bytes.length, true));
      // Set explicitly because many volumes are mounted noatime.
      await utimes(path, new Date(), mtime).catch(() => {});
      return bytes;
    } catch (error) {
      this.lru.remove(hash);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async set(hash: string, bytes: Uint8Array) {
    if (!this.lru.accepts(bytes.length)) return;
    const path = this.path(hash);
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
    await this.evict(this.lru.add(hash, bytes.length, true));
  }

  async delete(hash: string) {
    this.lru.remove(hash);
    await rm(this.path(hash), { force: true });
  }

  private async evict(hashes: string[]) {
    for (const hash of hashes) await rm(this.path(hash), { force: true });
  }

  private path(hash: string) {
    return join(this.dir, `${hash}.trace`);
  }
}

// ── Cache ─────────────────────────────────────────────────────────────────

const NEGATIVE_TTL_MS = 5000;
const NEGATIVE_MAX = 1000;

export interface ReadThrough {
  /**
   * The trace's locator. Concurrent loads and remembered failures are shared
   * per hash *and* locator, so a second trace that names the same hash with a
   * dead CID cannot fail the purchases of the first.
   */
  source: string;
  /** Must not depend on one request's signal: the result is shared. */
  load: () => Promise<Uint8Array>;
  /** Stops this caller's wait; the shared load continues. */
  signal?: AbortSignal;
}

export class VerifiedTraceCache {
  private readonly inFlight = new Map<string, Promise<Uint8Array>>();
  private readonly failed = new Map<string, { until: number; error: unknown }>();

  /** `tiers` run from fastest to slowest. */
  constructor(
    private readonly tiers: CacheStore[],
    private readonly metrics: TraceMetrics = noMetrics,
    private readonly clock: () => number = Date.now,
  ) {}

  /** Reads the cache; with `through`, loads, verifies and stores on a miss. */
  get(hash: string): Promise<Uint8Array | undefined>;
  get(hash: string, through: ReadThrough): Promise<Uint8Array>;
  async get(hash: string, through?: ReadThrough): Promise<Uint8Array | undefined> {
    const key = normalizeKey(hash);
    if (!through) return this.read(key);
    const id = `${key} ${through.source}`;
    let pending = this.inFlight.get(id);
    if (!pending) {
      pending = this.readThrough(key, id, through.load).finally(() => this.inFlight.delete(id));
      // Every waiter may have left by the time this settles.
      pending.catch(() => {});
      this.inFlight.set(id, pending);
    }
    return abortable(pending, through.signal);
  }

  async putVerified(hash: string, bytes: Uint8Array): Promise<void> {
    const key = normalizeKey(hash);
    if (!verifyTraceHash(bytes, key)) throw new Error("Refusing to cache unverified bytes");
    await this.store(key, bytes, this.tiers);
  }

  private async readThrough(key: string, id: string, load: ReadThrough["load"]) {
    const cached = await this.read(key);
    if (cached) return cached;
    const failure = this.failed.get(id);
    if (failure && this.clock() < failure.until) throw failure.error;
    this.failed.delete(id);
    try {
      const bytes = await load();
      await this.putVerified(key, bytes);
      return bytes;
    } catch (error) {
      if (this.failed.size >= NEGATIVE_MAX) this.failed.delete(this.failed.keys().next().value!);
      this.failed.set(id, { until: this.clock() + NEGATIVE_TTL_MS, error });
      throw error;
    }
  }

  private async read(key: string): Promise<Uint8Array | undefined> {
    for (const [i, tier] of this.tiers.entries()) {
      // A broken cache volume must not stop sales: treat it as a miss.
      const bytes = await tier.get(key).catch(() => undefined);
      if (!bytes) continue;
      if (tier.persistent && !verifyTraceHash(bytes, key)) {
        this.metrics.poisoned(tier.name);
        await tier.delete(key).catch(() => {});
        continue;
      }
      this.metrics.cacheHit(tier.name);
      await this.store(key, bytes, this.tiers.slice(0, i));
      return bytes;
    }
    this.metrics.cacheMiss();
    return undefined;
  }

  private async store(key: string, bytes: Uint8Array, tiers: CacheStore[]) {
    for (const tier of tiers) await tier.set(key, bytes).catch(() => {});
  }
}

// ── Gateway fetch ─────────────────────────────────────────────────────────

/** Rejects with the signal's reason even if `promise` ignores the signal. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Reads a body of at most `maxBytes`. The streamed count decides, since
 * `content-length` can lie; on overflow the request itself is aborted.
 */
export async function readBounded(
  response: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<Uint8Array> {
  const tooLarge = () => {
    const error = new TraceTooLargeError(maxBytes);
    controller.abort(error);
    return error;
  };
  const declared = response.headers.get("content-length");
  if (declared !== null && !/^\d+$/.test(declared)) {
    const error = new Error("Invalid content-length");
    controller.abort(error);
    throw error;
  }
  if (declared !== null && Number(declared) > maxBytes) throw tooLarge();
  if (!response.body) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await abortable(reader.read(), controller.signal);
      if (done) break;
      total += value.length;
      if (total > maxBytes) throw tooLarge();
      chunks.push(value);
    }
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    throw error;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

const MAX_REDIRECTS = 3;

/** Follows at most three redirects, all within the first URL's scheme. */
async function fetchSameScheme(
  fetchImpl: typeof fetch,
  first: string,
  signal: AbortSignal,
): Promise<Response> {
  let url = new URL(first);
  for (let hops = 0; ; hops++) {
    const response = await abortable(fetchImpl(url.href, { signal, redirect: "manual" }), signal);
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) return response;
    void response.body?.cancel().catch(() => {});
    const next = new URL(location, url);
    if (hops >= MAX_REDIRECTS || next.protocol !== url.protocol)
      throw new Error("Gateway redirect refused");
    url = next;
  }
}

export interface FetchVerifiedOptions {
  /** Registry locator: `ipfs://…`, `/ipfs/…` or a bare CID. */
  cid: string;
  expectedHash: string;
  pool: GatewayPool;
  maxBytes: number;
  /** Per gateway. */
  timeoutMs: number;
  /** For the whole call. */
  deadlineMs: number;
  /** Head start each gateway gets before the next one is tried as well. */
  hedgeDelayMs: number;
  fetchImpl?: typeof fetch;
  /** The caller's own cancellation; never held against a gateway. */
  signal?: AbortSignal;
  metrics?: TraceMetrics;
}

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Returns the first response whose SHA-256 equals `expectedHash`. Gateways
 * start in pool order, each one `hedgeDelayMs` after the previous or as soon
 * as the previous fails. The first success aborts the others.
 */
export async function fetchVerified(o: FetchVerifiedOptions): Promise<Uint8Array> {
  const { pool, metrics = noMetrics, fetchImpl = fetch } = o;
  const locator = parseTraceLocator(o.cid);
  // The CID comes from chain data. Plain segments keep `..`, `?` and `#` from
  // pointing the request at another gateway path.
  if (
    locator.kind !== "ipfs" ||
    !SEGMENT_RE.test(locator.cid) ||
    locator.path.some((p) => p === "." || p === "..")
  )
    throw new GatewaysExhaustedError(new Map([["locator", "unsupported"]]));

  o.signal?.throwIfAborted();
  const WON = new Error("Another gateway answered first");
  const DEADLINE = new Error("Trace deadline exceeded");
  const overall = new AbortController();
  const onCallerAbort = () => overall.abort(o.signal!.reason);
  o.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const deadline = setTimeout(() => overall.abort(DEADLINE), o.deadlineMs);
  const failures = new Map<string, string>();

  const attempt = async (gateway: string): Promise<Uint8Array> => {
    overall.signal.throwIfAborted();
    const controller = new AbortController();
    const onOverallAbort = () => controller.abort(overall.signal.reason);
    overall.signal.addEventListener("abort", onOverallAbort, { once: true });
    const TIMEOUT = new Error("Gateway timed out");
    const timer = setTimeout(() => controller.abort(TIMEOUT), o.timeoutMs);
    const index = pool.index(gateway);
    const start = performance.now();
    try {
      const url = gatewayUrl(gateway, locator.cid, locator.path);
      const response = await fetchSameScheme(fetchImpl, url, controller.signal);
      if (!response.ok) {
        controller.abort();
        throw new Error(`HTTP ${response.status}`);
      }
      const bytes = await readBounded(response, o.maxBytes, controller);
      if (!verifyTraceHash(bytes, o.expectedHash)) throw new HashMismatchError();
      // Another gateway may have won while this body was arriving.
      overall.signal.throwIfAborted();
      const ms = performance.now() - start;
      pool.success(gateway, ms);
      metrics.gateway(index, "ok", ms);
      overall.abort(WON);
      return bytes;
    } catch (error) {
      const ms = performance.now() - start;
      const cause = overall.signal.reason;
      if (overall.signal.aborted && cause !== DEADLINE) {
        // Cancelled, not failed. Losing still says this gateway is slower.
        if (cause === WON) pool.sample(gateway, ms);
        throw error;
      }
      const reason: GatewayFailure =
        error instanceof TraceTooLargeError
          ? "too_large"
          : error instanceof HashMismatchError
            ? "mismatch"
            : error === TIMEOUT || overall.signal.aborted
              ? "timeout"
              : "http";
      failures.set(String(index), reason);
      pool.failure(gateway, reason);
      metrics.gateway(index, reason, ms);
      throw error;
    } finally {
      clearTimeout(timer);
      overall.signal.removeEventListener("abort", onOverallAbort);
    }
  };

  let turn: Promise<unknown> = Promise.resolve();
  const attempts = pool.ordered().map((gateway) => {
    const run = turn.then(() => attempt(gateway));
    turn = turn.then(() => {
      const settled = new AbortController();
      return Promise.race([
        run.catch(() => {}),
        sleep(o.hedgeDelayMs, undefined, {
          signal: AbortSignal.any([settled.signal, overall.signal]),
        }).catch(() => {}),
      ]).finally(() => settled.abort());
    });
    return run;
  });

  try {
    return await Promise.any(attempts);
  } catch {
    if (o.signal?.aborted) throw o.signal.reason;
    const exhausted = new GatewaysExhaustedError(failures);
    throw exhausted.commonReason === "too_large" ? new TraceTooLargeError(o.maxBytes) : exhausted;
  } finally {
    clearTimeout(deadline);
    o.signal?.removeEventListener("abort", onCallerAbort);
  }
}
