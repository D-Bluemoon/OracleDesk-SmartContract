import { Keypair, rpc } from "@stellar/stellar-sdk";

export interface Channel {
  address: string;
  keypair: Keypair;
  nextSeq: bigint;
  /** true when nextSeq is known to be stale — forces a resync on the next acquire. */
  stale: boolean;
  retired: boolean;
}

export interface ChannelLease {
  channel: Channel;
  sequence: bigint;
  release(outcome: "applied" | "unused" | "unknown"): void;
}

export interface ChannelJournal {
  write(record: {
    id: string;
    stage: "reserved" | "signed" | "submitting" | "submitted" | "uncertain" | "expired" | "superseded";
    source?: string;
    sequence?: string;
    hash?: string;
  }): Promise<void>;
  latestById?(id: string): Promise<unknown[]>;
}

/** A pool of independent Stellar transaction sources.
 *
 * Each channel is exclusively held for the whole build-sign-submit window.
 * Sequence numbers are tracked per channel and advanced on "applied",
 * unchanged on "unused", and resynced on "unknown" before the next lease.
 */
export class ChannelPool {
  private readonly channels: Channel[];
  /** Addresses currently held by an unreleased lease. */
  private readonly busy = new Set<string>();
  /** Resolve callbacks for callers waiting for a free channel. */
  private readonly waiters: Array<() => void> = [];

  constructor(
    channels: Channel[],
    private readonly server: rpc.Server,
    private readonly journal: ChannelJournal,
  ) {
    this.channels = channels;
  }

  static fromSecrets(secrets: string[], server: rpc.Server, journal: ChannelJournal): ChannelPool {
    const channels = secrets.map((secret) => {
      const keypair = Keypair.fromSecret(secret);
      return {
        address: keypair.publicKey(),
        keypair,
        nextSeq: 0n,
        stale: true,
        retired: false,
      } satisfies Channel;
    });
    return new ChannelPool(channels, server, journal);
  }

  /** Returns an exclusive lease for a free channel. Waits if all channels are busy.
   * Throws immediately if the signal is already aborted or all channels are retired. */
  async acquire(intent: string, signal: AbortSignal): Promise<ChannelLease> {
    for (;;) {
      if (signal.aborted) throw new Error("channel acquisition aborted");

      const free = this.channels.find((c) => !c.retired && !this.busy.has(c.address));
      if (free) {
        this.busy.add(free.address);
        // Resync when nextSeq has never been initialized or was flagged stale.
        if (free.nextSeq === 0n || free.stale) {
          await this.resync(free.address);
          free.stale = false;
        }
        const sequence = free.nextSeq;
        await this.journal.write({
          id: intent,
          stage: "reserved",
          source: free.address,
          sequence: sequence.toString(),
        });
        return this.buildLease(free, intent, sequence);
      }

      if (this.channels.every((c) => c.retired)) throw new Error("no active channel accounts");

      // All active channels are busy — wait until one is released or the signal fires.
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) { reject(new Error("channel acquisition aborted")); return; }
        const onAbort = () => {
          const idx = this.waiters.indexOf(resolve);
          if (idx !== -1) this.waiters.splice(idx, 1);
          reject(new Error("channel acquisition aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        this.waiters.push(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    }
  }

  private buildLease(channel: Channel, intent: string, sequence: bigint): ChannelLease {
    let released = false;
    return {
      channel,
      sequence,
      release: (outcome) => {
        if (released) return;
        released = true;
        if (outcome === "applied") {
          channel.nextSeq = sequence + 1n;
        } else if (outcome === "unknown") {
          // Force a resync before the next acquire on this channel.
          channel.stale = true;
        } else {
          // "unused" — sequence is still valid; just journal the expiry.
          void this.journal.write({
            id: intent,
            stage: "expired",
            source: channel.address,
            sequence: sequence.toString(),
          });
        }
        this.busy.delete(channel.address);
        // Wake the oldest waiter.
        this.waiters.shift()?.();
      },
    };
  }

  async resync(address: string): Promise<bigint> {
    const channel = this.channels.find((item) => item.address === address);
    if (!channel) throw new Error(`unknown channel ${address}`);
    const account = await this.server.getAccount(address);
    channel.nextSeq = BigInt(account.sequenceNumber()) + 1n;
    channel.stale = false;
    return channel.nextSeq;
  }

  /** Resyncs every channel from the network. Run at startup before the first lease. */
  async recover(): Promise<void> {
    for (const channel of this.channels) {
      await this.resync(channel.address);
    }
  }

  /** Marks the given address as retired so no new leases are issued for it. */
  retire(address: string): void {
    const channel = this.channels.find((c) => c.address === address);
    if (channel) channel.retired = true;
  }

  /** All channels (for inspection by the maintenance task). */
  all(): readonly Channel[] {
    return this.channels;
  }

  /** True when this address currently holds a lease. */
  isBusy(address: string): boolean {
    return this.busy.has(address);
  }
}
