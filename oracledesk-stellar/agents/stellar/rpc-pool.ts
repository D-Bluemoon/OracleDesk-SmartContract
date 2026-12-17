/**
 * RPC endpoint pool with health scoring and a monotonic ledger high-water
 * mark (#359).
 *
 * Every response the agents act on carries a `latestLedger`. The pool keeps
 * the highest one it has ever accepted (`highWater`) and refuses responses
 * more than `maxLagLedgers` behind it, so a lagging provider can never move
 * a decision back in time. The high-water mark is persisted through
 * `HighWaterStore` so a restart onto a lagging provider cannot do so either.
 *
 * This module is transport-agnostic: probing goes through `RpcProbe`, so the
 * adapter can back it with `rpc.Server` and tests with a fake.
 */

export interface RpcProbe {
  /** `getHealth` + `getLatestLedger` for one endpoint. Throws when unreachable. */
  probe(url: string): Promise<{ healthy: boolean; latestLedger: number; oldestLedger: number }>;
}

export interface HighWaterStore {
  load(): Promise<number | undefined>;
  save(ledger: number): Promise<void>;
}

export interface Endpoint {
  url: string;
  latencyEwmaMs: number;
  /** Exponentially weighted error rate in [0, 1]. */
  errorRate: number;
  latestLedger: number;
  oldestLedger: number;
  down: boolean;
  /** While down: not picked before this time (ms). */
  retryAt: number;
  /** Consecutive failures, drives the backoff. */
  failures: number;
}

export interface RpcPoolOptions {
  maxLagLedgers?: number;
  /** First retry delay for a down endpoint; doubles per failure. */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Weight of the newest sample in the latency / error EWMAs. */
  ewmaAlpha?: number;
  /** Milliseconds of latency one unit of error rate costs in the score. */
  errorPenaltyMs?: number;
  now?: () => number;
  store?: HighWaterStore;
}

export class StaleResponseError extends Error {
  constructor(
    readonly url: string,
    readonly latestLedger: number,
    readonly highWater: number,
  ) {
    super(`RPC ${url} is at ledger ${latestLedger}, behind the high-water mark ${highWater}`);
  }
}

export class NoEndpointError extends Error {}

/** Parses `STELLAR_RPC_URLS`: comma-separated, http(s) only, duplicates dropped, order kept. */
export function parseRpcUrls(value: string): string[] {
  const urls: string[] = [];
  for (const raw of value.split(",").map((s) => s.trim()).filter(Boolean)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error(`STELLAR_RPC_URLS: ${JSON.stringify(raw)} is not a URL`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`STELLAR_RPC_URLS: ${JSON.stringify(raw)} must be an http(s) URL`);
    }
    if (!urls.includes(raw)) urls.push(raw);
  }
  if (urls.length === 0) throw new Error("STELLAR_RPC_URLS must list at least one URL");
  return urls;
}

export class RpcPool {
  private readonly endpoints: Endpoint[];
  private hw = 0;
  private readonly maxLag: number;
  private readonly backoffBase: number;
  private readonly backoffMax: number;
  private readonly alpha: number;
  private readonly errorPenalty: number;
  private readonly now: () => number;
  private readonly store?: HighWaterStore;
  private saving: Promise<void> = Promise.resolve();

  constructor(urls: string[], opts: RpcPoolOptions = {}) {
    if (urls.length === 0) throw new Error("RpcPool needs at least one endpoint");
    this.endpoints = urls.map((url) => ({
      url,
      latencyEwmaMs: 0,
      errorRate: 0,
      latestLedger: 0,
      oldestLedger: 0,
      down: false,
      retryAt: 0,
      failures: 0,
    }));
    this.maxLag = opts.maxLagLedgers ?? 1;
    this.backoffBase = opts.backoffBaseMs ?? 1_000;
    this.backoffMax = opts.backoffMaxMs ?? 60_000;
    this.alpha = opts.ewmaAlpha ?? 0.2;
    this.errorPenalty = opts.errorPenaltyMs ?? 2_000;
    this.now = opts.now ?? Date.now;
    this.store = opts.store;
  }

  /** Restores the persisted high-water mark. Call once before first use. */
  async init(): Promise<void> {
    const saved = await this.store?.load();
    if (saved !== undefined && saved > this.hw) this.hw = saved;
  }

  /** The highest `latestLedger` ever accepted. */
  highWater(): number {
    return this.hw;
  }

  /** The lowest ledger a response may report and still be acted on. */
  minAcceptableLedger(): number {
    return Math.max(0, this.hw - this.maxLag);
  }

  snapshot(): readonly Readonly<Endpoint>[] {
    return this.endpoints.map((e) => ({ ...e }));
  }

  private get(url: string): Endpoint {
    const e = this.endpoints.find((x) => x.url === url);
    if (!e) throw new Error(`unknown RPC endpoint ${url}`);
    return e;
  }

  private available(e: Endpoint): boolean {
    return !e.down || this.now() >= e.retryAt;
  }

  private score(e: Endpoint): number {
    return e.latencyEwmaMs + e.errorRate * this.errorPenalty;
  }

  /**
   * The best endpoint: reachable (or due a retry), then not lagging, then
   * lowest latency with an error-rate penalty. Ties keep configured order.
   */
  pick(opts: { exclude?: string[]; minLedger?: number } = {}): Endpoint {
    const minLedger = Math.max(opts.minLedger ?? 0, this.minAcceptableLedger());
    const candidates = this.endpoints.filter((e) => !opts.exclude?.includes(e.url) && this.available(e));
    if (candidates.length === 0) throw new NoEndpointError("no RPC endpoint is available");
    const fresh = candidates.filter((e) => e.latestLedger === 0 || e.latestLedger >= minLedger);
    const pool = fresh.length > 0 ? fresh : candidates;
    let best = pool[0]!;
    for (const e of pool.slice(1)) {
      if (this.score(e) < this.score(best)) best = e;
    }
    return best;
  }

  /**
   * Records a response's `latestLedger`. Throws `StaleResponseError` (and
   * leaves the high-water mark alone) when it is older than the mark minus
   * the allowed lag; the caller then retries on another endpoint.
   */
  observe(url: string, latestLedger: number, oldestLedger?: number): void {
    const e = this.get(url);
    if (!Number.isSafeInteger(latestLedger) || latestLedger < 0) {
      throw new Error(`invalid latestLedger ${latestLedger} from ${url}`);
    }
    e.latestLedger = Math.max(e.latestLedger, latestLedger);
    if (oldestLedger !== undefined) e.oldestLedger = oldestLedger;
    if (latestLedger < this.minAcceptableLedger()) {
      throw new StaleResponseError(url, latestLedger, this.hw);
    }
    if (latestLedger > this.hw) {
      this.hw = latestLedger;
      const ledger = latestLedger;
      const store = this.store;
      if (store) this.saving = this.saving.then(() => store.save(ledger)).catch(() => undefined);
    }
  }

  /** Waits for pending high-water writes (shutdown, tests). */
  async flush(): Promise<void> {
    await this.saving;
  }

  recordSuccess(url: string, latencyMs: number): void {
    const e = this.get(url);
    e.latencyEwmaMs = e.latencyEwmaMs === 0 ? latencyMs : this.alpha * latencyMs + (1 - this.alpha) * e.latencyEwmaMs;
    e.errorRate = (1 - this.alpha) * e.errorRate;
    e.down = false;
    e.failures = 0;
    e.retryAt = 0;
  }

  /** Marks a transport failure; the endpoint is skipped until its backoff elapses. */
  recordFailure(url: string): void {
    const e = this.get(url);
    e.errorRate = this.alpha + (1 - this.alpha) * e.errorRate;
    e.failures += 1;
    e.down = true;
    const delay = Math.min(this.backoffMax, this.backoffBase * 2 ** (e.failures - 1));
    e.retryAt = this.now() + delay;
  }

  /** One health round: probes every endpoint that is up or due a retry. */
  async health(probe: RpcProbe): Promise<void> {
    await Promise.all(
      this.endpoints
        .filter((e) => this.available(e))
        .map(async (e) => {
          const start = this.now();
          try {
            const r = await probe.probe(e.url);
            if (!r.healthy) {
              this.recordFailure(e.url);
              return;
            }
            this.recordSuccess(e.url, this.now() - start);
            try {
              this.observe(e.url, r.latestLedger, r.oldestLedger);
            } catch (err) {
              if (!(err instanceof StaleResponseError)) throw err;
              // Lagging but reachable: keep it up, `pick` ranks it last.
            }
          } catch {
            this.recordFailure(e.url);
          }
        }),
    );
  }

  /**
   * A sticky endpoint for one simulate-then-submit pair. If the endpoint fails
   * before signing, call `failover()` and re-simulate on the new endpoint;
   * never reuse a simulation from another provider.
   */
  session(): RpcSession {
    return new RpcSession(this, this.pick().url);
  }
}

export class RpcSession {
  private tried: string[];

  constructor(
    private readonly pool: RpcPool,
    private current: string,
  ) {
    this.tried = [current];
  }

  get url(): string {
    return this.current;
  }

  /** Marks the current endpoint failed and moves to a fresh one. */
  failover(): string {
    this.pool.recordFailure(this.current);
    this.current = this.pool.pick({ exclude: this.tried }).url;
    this.tried.push(this.current);
    return this.current;
  }
}
