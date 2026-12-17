/**
 * Per-payment leases with fencing (#343), replacing payment-coordinator.ts.
 *
 * The coordinator renewed and released with an empty token, so with
 * `RedisStore` every lease looked lost after ttl/3 and every release was a
 * no-op; it also kept a `state:pay:*` keyspace parallel to the ledger. Here
 * the full `Lease` from `acquire` is kept and passed back, and the payment
 * ledger is the only payment state: a lease only says who may move it, and
 * its `fence` goes into every ledger transition.
 */
import type { Lease, SharedStore } from "./store.js";

export interface PaymentLease extends Lease {
  paymentId: string;
  /** Set when a renewal failed: the holder must not start a settle. */
  lost: boolean;
}

export class LeaseLost extends Error {
  override name = "LeaseLost";
}

export interface PaymentLeasesOptions {
  ttlMs?: number;
  /** Called when a renewal fails (logging). */
  onLost?: (lease: PaymentLease) => void;
}

export const leaseKey = (paymentId: string) => `pay:${paymentId}`;

export class PaymentLeases {
  readonly ttlMs: number;
  private readonly timers = new Map<PaymentLease, ReturnType<typeof setInterval>>();

  constructor(
    readonly store: SharedStore,
    private readonly opts: PaymentLeasesOptions = {},
  ) {
    this.ttlMs = opts.ttlMs ?? 30_000;
    if (!Number.isSafeInteger(this.ttlMs) || this.ttlMs < 30) throw new Error("lease ttl must be >= 30 ms");
  }

  /** `undefined` when another holder (any replica) has the payment. */
  async acquire(paymentId: string): Promise<PaymentLease | undefined> {
    const raw = await this.store.acquire(leaseKey(paymentId), this.ttlMs);
    if (!raw) return undefined;
    const lease: PaymentLease = { ...raw, paymentId, lost: false };
    const timer = setInterval(() => {
      this.store.renew(lease, this.ttlMs).then(
        (ok) => {
          if (!ok) this.markLost(lease);
        },
        () => this.markLost(lease),
      );
    }, Math.max(10, Math.floor(this.ttlMs / 3)));
    timer.unref?.();
    this.timers.set(lease, timer);
    return lease;
  }

  private markLost(lease: PaymentLease) {
    if (lease.lost) return;
    lease.lost = true;
    this.stopRenewal(lease);
    this.opts.onLost?.(lease);
  }

  private stopRenewal(lease: PaymentLease) {
    const t = this.timers.get(lease);
    if (t) clearInterval(t);
    this.timers.delete(lease);
  }

  /** Throws `LeaseLost` unless the lease is still held (checked in the store). */
  async assertHeld(lease: PaymentLease): Promise<void> {
    if (lease.lost) throw new LeaseLost(`lease on ${lease.paymentId} lost`);
    // A renewal is an atomic token check, so it doubles as the "still mine" probe.
    if (!(await this.store.renew(lease, this.ttlMs))) {
      this.markLost(lease);
      throw new LeaseLost(`lease on ${lease.paymentId} lost`);
    }
  }

  /** Stops renewal and releases; a no-op if the lease already expired. */
  async release(lease: PaymentLease): Promise<boolean> {
    this.stopRenewal(lease);
    return this.store.release(lease);
  }

  /** Test hook: stop renewing without releasing (simulates a crashed replica). */
  abandon(lease: PaymentLease): void {
    this.stopRenewal(lease);
  }

  /** Whether any replica currently holds the payment's lease. */
  async held(paymentId: string): Promise<boolean> {
    return (await this.store.get(`lock:${leaseKey(paymentId)}`)) !== undefined;
  }

  close(): void {
    for (const t of this.timers.values()) clearInterval(t);
    this.timers.clear();
  }
}
