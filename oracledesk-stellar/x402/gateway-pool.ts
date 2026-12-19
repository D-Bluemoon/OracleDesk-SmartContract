/**
 * Ordered IPFS gateways with one circuit breaker each (#350).
 *
 * Gateways are identified by their configured position in logs, metrics and
 * errors. Their URLs may hold access tokens, so they are never reported.
 */

export type GatewayFailure = "http" | "timeout" | "too_large" | "mismatch";
export type GatewayState = "closed" | "open" | "half-open";

export interface GatewayPoolOptions {
  gateways: string[];
  /** Consecutive failures that open a breaker; a mismatch counts as two. */
  failureThreshold: number;
  /** How long a breaker stays open before the gateway is tried again. */
  openMs: number;
  /** Successes a half-open gateway needs before its breaker closes. */
  halfOpenProbes: number;
}

const EWMA_WEIGHT = 0.3;

interface Health {
  failures: number;
  /** Undefined while the breaker is closed. */
  openedAt?: number;
  probes: number;
  latencyMs?: number;
}

export class GatewayPool {
  private readonly gateways: string[];
  private readonly health = new Map<string, Health>();

  constructor(
    private readonly options: GatewayPoolOptions,
    private readonly clock: () => number = Date.now,
  ) {
    this.gateways = [...new Set(options.gateways.map((g) => g.trim()).filter(Boolean))];
    if (!this.gateways.length) throw new Error("At least one IPFS gateway is required");
    this.gateways.forEach((gateway, i) => {
      // The message names the position only: the URL may hold a token.
      if (!/^https?:$/.test(URL.canParse(gateway) ? new URL(gateway).protocol : ""))
        throw new Error(`IPFS gateway ${i} must be an http(s) URL`);
      this.health.set(gateway, { failures: 0, probes: 0 });
    });
    for (const key of ["failureThreshold", "openMs", "halfOpenProbes"] as const)
      if (!Number.isSafeInteger(options[key]) || options[key] <= 0)
        throw new Error(`${key} must be a positive integer`);
  }

  /** Configured position, the only identity used outside this module. */
  index(gateway: string): number {
    return this.gateways.indexOf(gateway);
  }

  state(gateway: string, now = this.clock()): GatewayState {
    const { openedAt } = this.get(gateway);
    if (openedAt === undefined) return "closed";
    return now - openedAt >= this.options.openMs ? "half-open" : "open";
  }

  /**
   * Closed gateways by latency, then half-open ones. Gateways without a
   * latency sample come first, so each is measured. When every breaker is
   * open all gateways are returned: trying beats failing closed forever.
   */
  ordered(now = this.clock()): string[] {
    const in_ = (state: GatewayState) => this.gateways.filter((g) => this.state(g, now) === state);
    const closed = in_("closed").sort(
      (a, b) => (this.get(a).latencyMs ?? 0) - (this.get(b).latencyMs ?? 0),
    );
    const usable = [...closed, ...in_("half-open")];
    return usable.length ? usable : [...this.gateways];
  }

  success(gateway: string, ms: number): void {
    const h = this.get(gateway);
    this.sample(gateway, ms);
    h.failures = 0;
    if (h.openedAt !== undefined && ++h.probes >= this.options.halfOpenProbes) {
      h.openedAt = undefined;
      h.probes = 0;
    }
  }

  failure(gateway: string, reason: GatewayFailure): void {
    const h = this.get(gateway);
    // Wrong bytes mean a broken or malicious gateway, not a slow one.
    h.failures += reason === "mismatch" ? 2 : 1;
    h.probes = 0;
    if (h.openedAt !== undefined || h.failures >= this.options.failureThreshold)
      h.openedAt = this.clock();
  }

  /** Feeds the latency ranking only, e.g. for an attempt a faster one beat. */
  sample(gateway: string, ms: number): void {
    const h = this.get(gateway);
    h.latencyMs =
      h.latencyMs === undefined ? ms : h.latencyMs + EWMA_WEIGHT * (ms - h.latencyMs);
  }

  private get(gateway: string): Health {
    const h = this.health.get(gateway);
    if (!h) throw new Error("Unknown gateway");
    return h;
  }
}
