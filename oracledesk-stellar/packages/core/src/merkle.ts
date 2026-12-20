import { constantTimeEqualHex, concat, fromHex, toHex, utf8 } from "./hex.js";
import { sha256 } from "./sha256.js";

export const MAX_LEAVES = 4096;
export const MAX_PROOF_LEN = 12;
export const MERKLE_LEAF_PREFIX = new Uint8Array([0x00]);
export const MERKLE_NODE_PREFIX = new Uint8Array([0x01]);

export function cleanHex(hex: string): string {
  return hex.toLowerCase().replace(/^0x/, "");
}

export function hashLeaf(traceHashHex: string): string {
  const norm = cleanHex(traceHashHex);
  if (norm.length !== 64) {
    throw new Error("traceHash must be 32 bytes hex");
  }
  return toHex(sha256(concat(MERKLE_LEAF_PREFIX, fromHex(norm))));
}

export function hashNode(leftHex: string, rightHex: string): string {
  const left = cleanHex(leftHex);
  const right = cleanHex(rightHex);
  if (left.length !== 64 || right.length !== 64) {
    throw new Error("node hashes must be 32 bytes hex");
  }
  return toHex(sha256(concat(MERKLE_NODE_PREFIX, fromHex(left), fromHex(right))));
}

export interface MerkleTree {
  root: string;
  leafCount: number;
  layers: string[][];
}

export function buildTree(traceHashesHex: string[]): MerkleTree {
  if (traceHashesHex.length === 0) {
    throw new Error("cannot build Merkle tree from empty leaves");
  }
  if (traceHashesHex.length > MAX_LEAVES) {
    throw new Error(`leaf count exceeds maximum ${MAX_LEAVES}`);
  }

  const leaves = traceHashesHex.map(hashLeaf);
  const layers: string[][] = [leaves];
  let currentLayer = leaves;

  while (currentLayer.length > 1) {
    const nextLayer: string[] = [];
    for (let i = 0; i < currentLayer.length; i += 2) {
      if (i + 1 < currentLayer.length) {
        nextLayer.push(hashNode(currentLayer[i]!, currentLayer[i + 1]!));
      } else {
        // Odd node promoted unchanged
        nextLayer.push(currentLayer[i]!);
      }
    }
    layers.push(nextLayer);
    currentLayer = nextLayer;
  }

  return {
    root: currentLayer[0]!,
    leafCount: traceHashesHex.length,
    layers,
  };
}

export function proofFor(treeOrHashes: MerkleTree | string[], index: number): string[] {
  const tree = Array.isArray(treeOrHashes) ? buildTree(treeOrHashes) : treeOrHashes;
  if (index < 0 || index >= tree.leafCount) {
    throw new Error(`index ${index} out of bounds for leaf count ${tree.leafCount}`);
  }

  const proof: string[] = [];
  let currIdx = index;

  for (let l = 0; l < tree.layers.length - 1; l++) {
    const layer = tree.layers[l]!;
    const currLen = layer.length;

    if (currLen % 2 === 1 && currIdx === currLen - 1) {
      // Lone odd node promoted unchanged: no sibling in proof
    } else if (currIdx % 2 === 0) {
      // Sibling is on the right
      proof.push(layer[currIdx + 1]!);
    } else {
      // Sibling is on the left
      proof.push(layer[currIdx - 1]!);
    }

    currIdx = Math.floor(currIdx / 2);
  }

  return proof;
}

export function verifyInclusion(
  rootHex: string,
  leafCount: number,
  traceHashHex: string,
  index: number,
  proofHex: readonly string[],
): boolean {
  const traceHash = cleanHex(traceHashHex);
  if (!isHash(traceHash)) return false;
  return verifyProof(rootHex, leafCount, hashLeaf(traceHash), index, proofHex);
}

export function isHash(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

export function verifyProof(
  rootHex: string,
  leafCount: number,
  current: string,
  index: number,
  proofHex: readonly string[],
): boolean {
  if (!Number.isInteger(leafCount) || leafCount <= 0 || leafCount > MAX_LEAVES) return false;
  if (!Number.isInteger(index) || index < 0 || index >= leafCount) return false;
  if (proofHex.length > MAX_PROOF_LEN) return false;
  const root = cleanHex(rootHex);
  if (!isHash(root)) return false;
  let currIdx = index;
  let currLen = leafCount;
  let proofIdx = 0;

  while (currLen > 1) {
    if (currLen % 2 === 1 && currIdx === currLen - 1) {
      // Lone odd node promoted without sibling
    } else {
      const step = proofHex[proofIdx++];
      if (step === undefined) return false;
      const sibling = cleanHex(step);
      if (!isHash(sibling)) return false;
      if (currIdx % 2 === 0) {
        current = hashNode(current, sibling);
      } else {
        current = hashNode(sibling, current);
      }
    }

    currIdx = Math.floor(currIdx / 2);
    currLen = Math.floor((currLen + 1) / 2);
  }

  return proofIdx === proofHex.length && constantTimeEqualHex(current, root);
}

// ---------------------------------------------------------------------------
// V2 leaf encoding — binds agent / market / action / position (issue #308)
//
// v1 leaf: sha256(0x00 || trace_hash)
// v2 leaf: sha256(0x00 || 0x02 || trace_hash || agent_hash || market_id_be8 ||
//                         action_hash || position_be8)
//
// 0x02 is a version discriminant so a v2 leaf can never collide with v1.
// All string fields are sha256-hashed to give a fixed 32-byte slot.
// ---------------------------------------------------------------------------

export const MERKLE_V2_VERSION = new Uint8Array([0x02]);
export const MERKLE_V2_MAX_POSITION = 2 ** 32 - 1;

export interface TraceLeafV2 {
  traceHash: string;
  agent: string;
  marketId: bigint;
  action: string;
  /** 0-based position of this trace in the batch (u32, big-endian 8 bytes). */
  position: number;
}

export function hashField(s: string): Uint8Array {
  return sha256(utf8(s));
}

export function marketIdToBuffer(marketId: bigint): Uint8Array {
  if (marketId < 0n || marketId > 0xffff_ffff_ffff_ffffn) {
    throw new Error("marketId must fit in a u64");
  }
  const out = new Uint8Array(8);
  let v = marketId;
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function positionToBuffer(position: number): Uint8Array {
  if (!Number.isInteger(position) || position < 0 || position > MERKLE_V2_MAX_POSITION) {
    throw new Error("position must be a non-negative integer fitting in u32");
  }
  const out = new Uint8Array(8);
  out[4] = (position >>> 24) & 0xff;
  out[5] = (position >>> 16) & 0xff;
  out[6] = (position >>> 8) & 0xff;
  out[7] = position & 0xff;
  return out;
}

/**
 * Hashes a single trace into a v2 Merkle leaf.
 * The leaf binds all four semantic fields to prevent cross-batch replay attacks.
 */
export function hashLeafV2(leaf: TraceLeafV2): string {
  const norm = cleanHex(leaf.traceHash);
  if (norm.length !== 64) throw new Error("traceHash must be 32 bytes hex");
  return toHex(
    sha256(
      concat(
        MERKLE_LEAF_PREFIX,
        MERKLE_V2_VERSION,
        fromHex(norm),
        hashField(leaf.agent),
        marketIdToBuffer(leaf.marketId),
        hashField(leaf.action),
        positionToBuffer(leaf.position),
      ),
    ),
  );
}

export interface BatchTraceProof {
  root: string;
  leafCount: number;
  index: number;
  leaf: TraceLeafV2;
  proof: string[];
}

/**
 * Builds a v2 Merkle tree from a list of leaf descriptors and returns the
 * tree plus an inclusion proof for the requested index.
 */
export function prove_batched_trace(
  leaves: TraceLeafV2[],
  proofIndex: number,
): { tree: MerkleTree; batchProof: BatchTraceProof } {
  if (leaves.length === 0) throw new Error("cannot build tree from empty leaves");
  if (leaves.length > MAX_LEAVES) throw new Error(`leaf count exceeds maximum ${MAX_LEAVES}`);
  if (proofIndex < 0 || proofIndex >= leaves.length) {
    throw new Error(`proofIndex ${proofIndex} out of bounds`);
  }

  const leafHashes = leaves.map((l) => hashLeafV2(l));

  // Build tree from raw leaf hashes (bypassing hashLeaf — leaves are already hashed)
  const layers: string[][] = [leafHashes];
  let currentLayer = leafHashes;
  while (currentLayer.length > 1) {
    const nextLayer: string[] = [];
    for (let i = 0; i < currentLayer.length; i += 2) {
      if (i + 1 < currentLayer.length) {
        nextLayer.push(hashNode(currentLayer[i]!, currentLayer[i + 1]!));
      } else {
        nextLayer.push(currentLayer[i]!);
      }
    }
    layers.push(nextLayer);
    currentLayer = nextLayer;
  }

  const tree: MerkleTree = {
    root: currentLayer[0]!,
    leafCount: leaves.length,
    layers,
  };

  // Generate proof by walking up the tree
  const proof: string[] = [];
  let currIdx = proofIndex;
  for (let l = 0; l < tree.layers.length - 1; l++) {
    const layer = tree.layers[l]!;
    const currLen = layer.length;
    if (currLen % 2 === 1 && currIdx === currLen - 1) {
      // odd lone node — no sibling
    } else if (currIdx % 2 === 0) {
      proof.push(layer[currIdx + 1]!);
    } else {
      proof.push(layer[currIdx - 1]!);
    }
    currIdx = Math.floor(currIdx / 2);
  }

  return {
    tree,
    batchProof: {
      root: tree.root,
      leafCount: tree.leafCount,
      index: proofIndex,
      leaf: leaves[proofIndex]!,
      proof,
    },
  };
}

/**
 * Verifies a BatchTraceProof produced by prove_batched_trace.
 */
export function verifyBatchTraceProof(batchProof: BatchTraceProof): boolean {
  const { root, leafCount, index, leaf, proof } = batchProof;
  try {
    return verifyProof(root, leafCount, hashLeafV2(leaf), index, proof);
  } catch {
    return false;
  }
}
