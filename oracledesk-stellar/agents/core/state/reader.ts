/**
 * ChainStateReader: bounded, key-addressed Soroban RPC reads for market and
 * portfolio state (#495). Markets are enumerated from market-core's NextId,
 * ledger keys are fetched in chunks with bounded concurrency, and every
 * returned entry is matched to its market by decoding `entry.key` — never
 * by response position.
 */
import type { Api, Server as StellarServer } from "@stellar/stellar-sdk/rpc";
import type { xdr } from "@stellar/stellar-sdk";
import type { ChainMarket, PortfolioState, Snapshot } from "./types.js";
import { instanceKey, marketKey, parseKey, positionKey, readNextIdFromInstance, settleKey } from "./keys.js";
import { decodeMarket, decodePosition, decodeSettle } from "./decode.js";

type Chunk = { id: bigint; key: xdr.LedgerKey }[];
type ChunkOutcome =
  | { chunk: Chunk; res: Api.GetLedgerEntriesResponse }
  | { chunk: Chunk; error: unknown };
type EntryBucket = Partial<Record<"Market" | "Settle" | "Position", Api.LedgerEntryResult>>;

export interface ChainStateReaderOptions {
  marketContractId: string;
  /** Treasury contract: the position holder and `available_capital` view. */
  portfolioContractId: string;
  server: StellarServer;
  /** Abort signal to cancel in-flight reads */
  signal?: AbortSignal;
  /** Keys per getLedgerEntries call; clamped to 1..200. */
  stateKeysPerCall?: number;
  /** Concurrent chunk reads; clamped to 1..32. */
  stateReadConcurrency?: number;
  /** Largest latest-ledger spread across chunks still considered consistent. */
  maxLedgerDrift?: number;
  rpcTimeoutMs?: number;
  /** Read-only contract view, used for treasury `available_capital`. */
  readView?: (contractId: string, method: string) => Promise<unknown>;
  /** market-core `market_count` fallback when the instance entry is unreadable. */
  marketCount?: () => Promise<bigint>;
}

export class ChainStateReader {
  private readonly opts: ChainStateReaderOptions;

  constructor(opts: ChainStateReaderOptions) {
    this.opts = opts;
  }

  /**
   * A snapshot of every market (`ids` omitted: 0..NextId-1) or exactly the
   * requested `ids`, plus the treasury portfolio.
   */
  async readSnapshot(opts?: { ids?: bigint[] }): Promise<Snapshot> {
    const errors: Snapshot["errors"] = [];
    const keysPerCall = clamp(this.opts.stateKeysPerCall, 100, 1, 200);
    const concurrency = clamp(this.opts.stateReadConcurrency, 4, 1, 32);
    const drift = clamp(this.opts.maxLedgerDrift, 2, 0, 1000);
    const timeoutMs = clamp(this.opts.rpcTimeoutMs, 30_000, 100, 600_000);

    const requested = opts?.ids ?? (await this.enumerateIds(timeoutMs, errors));
    const ids = [...new Set(requested)];
    const { markets, positions, ledgers, latestLedger } = await this.readMarkets(
      ids,
      keysPerCall,
      concurrency,
      timeoutMs,
      errors,
    );
    const portfolio = await this.readPortfolio(positions, timeoutMs, errors);
    const ledgerCloseTime = await this.readLedgerCloseTime(latestLedger, timeoutMs, errors);
    return {
      ledgers,
      // Spread of the chunks' latestLedger values: a wider spread means the
      // snapshot mixes state from different points in time.
      consistent: ledgers.max - ledgers.min <= drift,
      ledgerCloseTime,
      markets,
      portfolio,
      errors,
    };
  }

  /** 0..nextId-1 from the market-core instance entry, else `marketCount`. */
  private async enumerateIds(timeoutMs: number, errors: Snapshot["errors"]): Promise<bigint[]> {
    const reasons: string[] = [];
    try {
      const res = await withTimeout(
        this.opts.server.getLedgerEntries(instanceKey(this.opts.marketContractId)),
        timeoutMs,
        "getLedgerEntries(instance) timed out",
      );
      const entry = res.entries[0];
      const nextId = entry ? readNextIdFromInstance(entry.val) : undefined;
      if (nextId !== undefined) return idRange(nextId);
      reasons.push("instance entry carries no NextId");
    } catch (e) {
      reasons.push(`instance read failed: ${message(e)}`);
    }
    if (this.opts.marketCount) {
      try {
        return idRange(await this.opts.marketCount());
      } catch (e) {
        reasons.push(`market_count failed: ${message(e)}`);
      }
    } else {
      reasons.push("no market_count fallback configured");
    }
    errors.push({ scope: "market-enum", message: reasons.join("; ") });
    return [];
  }

  private async readMarkets(
    ids: bigint[],
    keysPerCall: number,
    concurrency: number,
    timeoutMs: number,
    errors: Snapshot["errors"],
  ): Promise<{
    markets: Map<bigint, ChainMarket>;
    positions: Map<bigint, { yes: bigint; no: bigint }>;
    ledgers: { min: number; max: number };
    latestLedger: number | undefined;
  }> {
    const markets = new Map<bigint, ChainMarket>();
    const positions = new Map<bigint, { yes: bigint; no: bigint }>();
    if (ids.length === 0) return { markets, positions, ledgers: { min: 0, max: 0 }, latestLedger: undefined };

    const flat: Chunk = [];
    for (const id of ids) {
      flat.push(
        { id, key: marketKey(this.opts.marketContractId, id) },
        { id, key: settleKey(this.opts.marketContractId, id) },
        { id, key: positionKey(this.opts.marketContractId, id, this.opts.portfolioContractId) },
      );
    }
    const chunks: Chunk[] = [];
    for (let i = 0; i < flat.length; i += keysPerCall) chunks.push(flat.slice(i, i + keysPerCall));

    const results = await mapWithConcurrency(chunks, concurrency, async (chunk): Promise<ChunkOutcome> => {
      try {
        const res = await withTimeout(
          this.opts.server.getLedgerEntries(...chunk.map((c) => c.key)),
          timeoutMs,
          "getLedgerEntries(markets) timed out",
        );
        return { chunk, res };
      } catch (error) {
        return { chunk, error };
      }
    });

    const failedIds = new Set<bigint>();
    const archivedIds = new Set<bigint>();
    const byId = new Map<bigint, EntryBucket>();
    let min = Number.POSITIVE_INFINITY;
    let max = 0;
    let latestLedger: number | undefined;

    for (const outcome of results) {
      if ("error" in outcome) {
        errors.push({ scope: "markets", message: message(outcome.error) });
        for (const c of outcome.chunk) failedIds.add(c.id);
        continue;
      }
      const latest = outcome.res.latestLedger;
      latestLedger = latestLedger === undefined ? latest : Math.max(latestLedger, latest);
      min = Math.min(min, latest);
      max = Math.max(max, latest);
      for (const entry of outcome.res.entries) {
        const parsed = parseKey(entry.key);
        if (!parsed) continue;
        // Archived bytes are still on the RPC but are not live state (#323).
        if (entry.liveUntilLedgerSeq !== undefined && entry.liveUntilLedgerSeq < latest) {
          if (!archivedIds.has(parsed.id)) {
            archivedIds.add(parsed.id);
            errors.push({
              scope: "market-archived",
              marketId: parsed.id,
              message: `${parsed.kind} entry expired at ledger ${entry.liveUntilLedgerSeq}; restore it before use`,
            });
          }
          continue;
        }
        const bucket = byId.get(parsed.id) ?? {};
        bucket[parsed.kind] = entry;
        byId.set(parsed.id, bucket);
      }
    }

    for (const id of ids) {
      if (archivedIds.has(id) || failedIds.has(id)) continue;
      const market = this.assembleMarket(id, byId.get(id), positions, errors);
      if (market) markets.set(id, market);
    }

    const ledgers = min === Number.POSITIVE_INFINITY ? { min: 0, max: 0 } : { min, max };
    return { markets, positions, ledgers, latestLedger };
  }

  private assembleMarket(
    id: bigint,
    bucket: EntryBucket | undefined,
    positions: Map<bigint, { yes: bigint; no: bigint }>,
    errors: Snapshot["errors"],
  ): ChainMarket | undefined {
    const marketEntry = bucket?.Market;
    if (!marketEntry) {
      errors.push({ scope: "market-missing", marketId: id, message: `market ${id} has no live Market entry` });
      return undefined;
    }
    try {
      const market = decodeMarket(id, marketEntry.val);
      const settleEntry = bucket?.Settle;
      if (settleEntry) market.closed = decodeSettle(settleEntry.val);
      const positionEntry = bucket?.Position;
      if (positionEntry) positions.set(id, decodePosition(positionEntry.val));
      return market;
    } catch (e) {
      errors.push({ scope: "market-decode", marketId: id, message: message(e) });
      return undefined;
    }
  }

  private async readPortfolio(
    positions: Map<bigint, { yes: bigint; no: bigint }>,
    timeoutMs: number,
    errors: Snapshot["errors"],
  ): Promise<PortfolioState> {
    let availableCapital = 0n;
    if (this.opts.readView) {
      try {
        const raw = await withTimeout(
          this.opts.readView(this.opts.portfolioContractId, "available_capital"),
          timeoutMs,
          "readView(available_capital) timed out",
        );
        availableCapital = BigInt(raw as bigint);
      } catch (e) {
        errors.push({ scope: "portfolio", message: `available_capital: ${message(e)}` });
      }
    }
    return { treasury: this.opts.portfolioContractId, availableCapital, positions };
  }

  private async readLedgerCloseTime(
    startLedger: number | undefined,
    timeoutMs: number,
    errors: Snapshot["errors"],
  ): Promise<bigint | undefined> {
    if (startLedger === undefined) return undefined;
    try {
      const res = await withTimeout(
        this.opts.server.getLedgers({ startLedger, pagination: { limit: 1 } }),
        timeoutMs,
        "getLedgers timed out",
      );
      const ledger = res.ledgers[0];
      if (!ledger) throw new Error(`ledger ${startLedger} not returned`);
      return BigInt(ledger.ledgerCloseTime);
    } catch (e) {
      errors.push({ scope: "ledger-time", message: message(e) });
      return undefined;
    }
  }
}

function idRange(nextId: bigint): bigint[] {
  const ids: bigint[] = [];
  for (let i = 0n; i < nextId; i++) ids.push(i);
  return ids;
}

function clamp(v: number | undefined, fallback: number, min: number, max: number): number {
  return v === undefined ? fallback : Math.min(max, Math.max(min, Math.trunc(v)));
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, msg: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
