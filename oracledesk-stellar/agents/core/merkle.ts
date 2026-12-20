/**
 * Merkle batch anchoring for reasoning traces (#54).
 *
 * An agent collects N trace hashes off-chain, builds a domain-separated
 * second-preimage resistant Merkle tree, and anchors only the 32-byte root
 * plus a manifest CID on-chain via publish_trace_batch.
 *
 * Tree definition:
 * - Leaves: sha256(0x00 || trace_hash)
 * - Inner nodes: sha256(0x01 || left || right)
 * - Odd nodes: promoted unchanged to the next layer
 * - MAX_LEAVES: 4096 (proof length <= 12)
 */

import { canonicalize, type ReasoningTrace } from "./trace.js";
import { buildTree, cleanHex, MAX_LEAVES, type MerkleTree } from "@oracledesk/core/merkle";

export {
  MAX_LEAVES,
  MAX_PROOF_LEN,
  MERKLE_LEAF_PREFIX,
  MERKLE_NODE_PREFIX,
  cleanHex,
  hashLeaf,
  hashNode,
  buildTree,
  proofFor,
  verifyInclusion,
  isHash,
  verifyProof,
  MERKLE_V2_VERSION,
  MERKLE_V2_MAX_POSITION,
  hashField,
  marketIdToBuffer,
  positionToBuffer,
  hashLeafV2,
  prove_batched_trace,
  verifyBatchTraceProof,
} from "@oracledesk/core/merkle";
export type { MerkleTree, TraceLeafV2, BatchTraceProof } from "@oracledesk/core/merkle";

export interface QueuedBatchTrace {
  trace: ReasoningTrace;
  traceHash: string;
  cid: string;
}

export interface BatchManifest {
  version: "oracledesk.batch.manifest.v1";
  root: string;
  leafCount: number;
  publishedAt: number;
  traces: Array<{
    index: number;
    traceHash: string;
    cid: string;
    marketId: number | null;
    action: string;
  }>;
}

export class BatchCollector {
  private queue: QueuedBatchTrace[] = [];

  constructor(public readonly maxLeaves: number = MAX_LEAVES) {}

  add(item: QueuedBatchTrace): void {
    if (this.queue.length >= this.maxLeaves) {
      throw new Error(`batch is full (${this.maxLeaves} leaves)`);
    }
    this.queue.push(item);
  }

  get size(): number {
    return this.queue.length;
  }

  /**
   * Builds the tree and manifest for everything queued **without** removing
   * it. Call `remove` with the anchored hashes only once the batch is
   * confirmed on chain, so a crash between pin and anchor loses nothing.
   */
  flush(): {
    tree: MerkleTree;
    manifest: BatchManifest;
    traces: QueuedBatchTrace[];
  } {
    if (this.queue.length === 0) {
      throw new Error("cannot flush empty batch");
    }

    const traces = [...this.queue];

    const traceHashes = traces.map((t) => t.traceHash);
    const tree = buildTree(traceHashes);

    const manifest: BatchManifest = {
      version: "oracledesk.batch.manifest.v1",
      root: tree.root,
      leafCount: tree.leafCount,
      publishedAt: Math.floor(Date.now() / 1000),
      traces: traces.map((t, idx) => ({
        index: idx,
        traceHash: t.traceHash,
        cid: t.cid,
        marketId: t.trace.marketId,
        action: t.trace.action,
      })),
    };

    return { tree, manifest, traces };
  }

  /** Drops confirmed leaves from the queue. Returns how many were removed. */
  remove(traceHashes: Iterable<string>): number {
    const done = new Set(Array.from(traceHashes, cleanHex));
    const before = this.queue.length;
    this.queue = this.queue.filter((t) => !done.has(cleanHex(t.traceHash)));
    return before - this.queue.length;
  }
}

// ---------------------------------------------------------------------------
// Deterministic anchoring manifest (#360)
// ---------------------------------------------------------------------------

/** Manifests are pinned as one raw IPFS block, so they share the trace size cap. */
export const MAX_MANIFEST_BYTES = 1024 * 1024;

/**
 * Manifest pinned before `publish_trace_batch`. It is canonical JSON (keys
 * sorted, no whitespace) and carries no wall-clock time, so rebuilding it
 * from the same inputs after a crash yields the same bytes and the same CID.
 * Leaves use the v1 encoding the registry's `compute_merkle_root` checks.
 */
export interface BatchManifestV2 {
  version: "oracledesk.batch.manifest.v2";
  /** sha256 hex of the network passphrase. */
  network: string;
  /** Reasoning-registry contract id. */
  registry: string;
  agent: string;
  root: string;
  leafCount: number;
  leafEncoding: "sha256(0x00||trace_hash)";
  nodeEncoding: "sha256(0x01||l||r)";
  oddNode: "promote";
  /** Ledger read once when the batch was built and stored with the batch record. */
  createdAtLedger: number;
  traces: Array<{
    index: number;
    traceHash: string;
    cid: string;
    marketId: string | null;
    action: string;
  }>;
}

export interface ManifestV2Entry {
  traceHash: string;
  cid: string;
  marketId: string | number | bigint | null;
  action: string;
}

export interface ManifestV2Input {
  network: string;
  registry: string;
  agent: string;
  createdAtLedger: number;
  traces: ManifestV2Entry[];
}

/**
 * Builds the tree and the canonical manifest bytes for one batch. Duplicate
 * trace hashes are dropped (first occurrence kept) so `leafCount` always
 * equals the number of distinct manifest entries.
 */
export function buildManifestV2(input: ManifestV2Input): {
  tree: MerkleTree;
  manifest: BatchManifestV2;
  bytes: Uint8Array;
} {
  if (!Number.isSafeInteger(input.createdAtLedger) || input.createdAtLedger < 0) {
    throw new Error("createdAtLedger must be a non-negative integer");
  }
  const network = cleanHex(input.network);
  if (!/^[0-9a-f]{64}$/.test(network)) {
    throw new Error("network must be the sha256 hex of the passphrase");
  }
  const seen = new Set<string>();
  const entries: ManifestV2Entry[] = [];
  for (const t of input.traces) {
    const hash = cleanHex(t.traceHash);
    if (seen.has(hash)) continue;
    seen.add(hash);
    entries.push({ ...t, traceHash: hash });
  }
  const tree = buildTree(entries.map((t) => t.traceHash));
  const manifest: BatchManifestV2 = {
    version: "oracledesk.batch.manifest.v2",
    network,
    registry: input.registry,
    agent: input.agent,
    root: tree.root,
    leafCount: tree.leafCount,
    leafEncoding: "sha256(0x00||trace_hash)",
    nodeEncoding: "sha256(0x01||l||r)",
    oddNode: "promote",
    createdAtLedger: input.createdAtLedger,
    traces: entries.map((t, index) => ({
      index,
      traceHash: t.traceHash,
      cid: t.cid,
      marketId: t.marketId === null ? null : String(t.marketId),
      action: t.action,
    })),
  };
  return { tree, manifest, bytes: new TextEncoder().encode(canonicalize(manifest)) };
}

/**
 * How many of `input.traces` (oldest first) fit in one batch: at most
 * `maxLeaves`, and few enough that the manifest stays within `maxBytes`.
 * Callers anchor that prefix and leave the rest queued for the next batch.
 */
export function manifestV2FitCount(
  input: ManifestV2Input,
  maxLeaves: number = MAX_LEAVES,
  maxBytes: number = MAX_MANIFEST_BYTES,
): number {
  const limit = Math.min(input.traces.length, maxLeaves, MAX_LEAVES);
  const fits = (n: number) =>
    n === 0 || buildManifestV2({ ...input, traces: input.traces.slice(0, n) }).bytes.length <= maxBytes;
  if (fits(limit)) return limit;
  let lo = 0;
  let hi = limit;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}
