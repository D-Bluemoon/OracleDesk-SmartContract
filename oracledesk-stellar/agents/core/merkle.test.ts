import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import {
  BatchCollector,
  buildManifestV2,
  buildTree,
  hashLeaf,
  hashNode,
  MAX_LEAVES,
  MAX_MANIFEST_BYTES,
  manifestV2FitCount,
  proofFor,
  verifyInclusion,
} from "./merkle.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const VECTOR_PATH = join(HERE, "..", "..", "docs", "vectors", "merkle-v1.json");

interface VectorCase {
  index: number;
  trace_hash: string;
  proof: string[];
}

interface VectorGroup {
  leaf_count: number;
  root: string;
  traces: string[];
  cases: VectorCase[];
}

test("merkle-v1 golden vectors match tree and proof generation", () => {
  const file = readFileSync(VECTOR_PATH, "utf8");
  const vectors: Record<string, VectorGroup> = JSON.parse(file);

  for (const [sizeStr, group] of Object.entries(vectors)) {
    const size = Number(sizeStr);
    assert.equal(group.leaf_count, size);

    const tree = buildTree(group.traces);
    assert.equal(tree.root, group.root, `root mismatch for size ${size}`);

    for (const testCase of group.cases) {
      const generatedProof = proofFor(tree, testCase.index);
      assert.deepEqual(
        generatedProof,
        testCase.proof,
        `proof mismatch for size ${size} at index ${testCase.index}`,
      );

      const valid = verifyInclusion(
        group.root,
        group.leaf_count,
        testCase.trace_hash,
        testCase.index,
        generatedProof,
      );
      assert.equal(
        valid,
        true,
        `verifyInclusion failed for size ${size} at index ${testCase.index}`,
      );
    }
  }
});

test("second-preimage resistance: leaf domain prefix differs from node prefix", () => {
  const dummy = "ab".repeat(32);
  const leaf = hashLeaf(dummy);
  const node = hashNode(dummy, dummy);
  assert.notEqual(leaf, node);
});

test("verifyInclusion rejects tampered inputs", () => {
  const dummy = [
    "11".repeat(32),
    "22".repeat(32),
    "33".repeat(32),
  ];
  const tree = buildTree(dummy);
  const proof = proofFor(tree, 0);

  // Wrong root
  assert.equal(verifyInclusion("00".repeat(32), 3, dummy[0], 0, proof), false);

  // Wrong trace hash
  assert.equal(verifyInclusion(tree.root, 3, "ff".repeat(32), 0, proof), false);

  // Wrong index
  assert.equal(verifyInclusion(tree.root, 3, dummy[0], 1, proof), false);

  // Out of bounds index
  assert.equal(verifyInclusion(tree.root, 3, dummy[0], 3, proof), false);

  // Tampered proof element
  const badProof = ["00".repeat(32), ...proof.slice(1)];
  assert.equal(verifyInclusion(tree.root, 3, dummy[0], 0, badProof), false);

  // Extra proof elements (> 12)
  const hugeProof = Array(13).fill("aa".repeat(32));
  assert.equal(verifyInclusion(tree.root, 3, dummy[0], 0, hugeProof), false);
});

test("BatchCollector collects traces and flushes valid manifest", () => {
  const collector = new BatchCollector(MAX_LEAVES);
  assert.equal(collector.size, 0);

  collector.add({
    trace: {
      agent: "trader",
      marketId: 1,
      action: "buy",
      reasoning: "signal",
      inputs: {},
      timestamp: 100,
    },
    traceHash: "11".repeat(32),
    cid: "ipfs://cid-1",
  });

  collector.add({
    trace: {
      agent: "trader",
      marketId: 2,
      action: "skip",
      reasoning: "low edge",
      inputs: {},
      timestamp: 101,
    },
    traceHash: "22".repeat(32),
    cid: "ipfs://cid-2",
  });

  assert.equal(collector.size, 2);

  const { tree, manifest, traces } = collector.flush();
  // flush only peeks: leaves stay queued until the batch is confirmed.
  assert.equal(collector.size, 2);
  assert.equal(tree.leafCount, 2);
  assert.equal(manifest.leafCount, 2);
  assert.equal(manifest.root, tree.root);
  assert.equal(manifest.traces.length, 2);
  assert.equal(manifest.traces[0].traceHash, "11".repeat(32));
  assert.equal(manifest.traces[1].traceHash, "22".repeat(32));

  // Verify inclusion of both traces in flushed tree
  assert.equal(verifyInclusion(tree.root, 2, traces[0].traceHash, 0, proofFor(tree, 0)), true);
  assert.equal(verifyInclusion(tree.root, 2, traces[1].traceHash, 1, proofFor(tree, 1)), true);
});

test("flush peeks without clearing; remove drops only confirmed leaves", () => {
  const collector = new BatchCollector(MAX_LEAVES);
  for (const n of ["11", "22", "33"]) {
    collector.add({
      trace: { agent: "trader", marketId: 1, action: "skip", reasoning: "r", inputs: {}, timestamp: 1 },
      traceHash: n.repeat(32),
      cid: `bafk-${n}`,
    });
  }
  const first = collector.flush();
  const again = collector.flush();
  assert.equal(again.tree.root, first.tree.root);
  assert.equal(collector.size, 3);
  assert.equal(collector.remove(["11".repeat(32), `0x${"22".repeat(32)}`]), 2);
  assert.equal(collector.size, 1);
  assert.equal(collector.flush().traces[0].traceHash, "33".repeat(32));
});

// ---- manifest v2 (#360) ------------------------------------------------------

const manifestInput = (n: number) => ({
  network: createHash("sha256").update("Test SDF Network ; September 2015").digest("hex"),
  registry: "CREGISTRY",
  agent: "GAGENT",
  createdAtLedger: 123_456,
  traces: Array.from({ length: n }, (_, i) => ({
    traceHash: createHash("sha256").update(`trace-${i}`).digest("hex"),
    cid: `bafkreitrace${i}`,
    marketId: i % 2 === 0 ? BigInt(i) : null,
    action: i % 3 === 0 ? "skip" : "evaluate",
  })),
});

test("manifest v2 is byte-identical on rebuild", () => {
  const a = buildManifestV2(manifestInput(5));
  const b = buildManifestV2(manifestInput(5));
  assert.deepEqual(a.bytes, b.bytes);
  const text = new TextDecoder().decode(a.bytes);
  assert.equal(text.includes(" "), false);
  assert.equal(text.includes("publishedAt"), false);
  const parsed = JSON.parse(text);
  assert.deepEqual(Object.keys(parsed), [...Object.keys(parsed)].sort());
  assert.equal(parsed.version, "oracledesk.batch.manifest.v2");
  assert.equal(parsed.leafEncoding, "sha256(0x00||trace_hash)");
  assert.equal(parsed.root, a.tree.root);
  assert.equal(parsed.traces[0].marketId, "0");
  assert.equal(parsed.traces[1].marketId, null);
});

test("manifest v2 root and proofs match the v1 tree", () => {
  const input = manifestInput(7);
  const { tree, manifest } = buildManifestV2(input);
  assert.equal(tree.root, buildTree(input.traces.map((t) => t.traceHash)).root);
  for (const entry of manifest.traces) {
    assert.equal(
      verifyInclusion(manifest.root, manifest.leafCount, entry.traceHash, entry.index, proofFor(tree, entry.index)),
      true,
    );
  }
});

test("manifest v2 drops duplicate trace hashes so leafCount matches entries", () => {
  const input = manifestInput(3);
  input.traces.push({ ...input.traces[1]!, traceHash: input.traces[1]!.traceHash.toUpperCase() });
  const { manifest } = buildManifestV2(input);
  assert.equal(manifest.leafCount, 3);
  assert.equal(manifest.traces.length, 3);
});

test("size cap splits batches under the manifest byte limit", () => {
  const input = manifestInput(40);
  assert.equal(manifestV2FitCount(input), 40);
  assert.equal(manifestV2FitCount(input, 16), 16);
  const oneEntry = buildManifestV2({ ...input, traces: input.traces.slice(0, 1) }).bytes.length;
  const cap = oneEntry + 1_000;
  const n = manifestV2FitCount(input, MAX_LEAVES, cap);
  assert.ok(n > 1 && n < 40);
  assert.ok(buildManifestV2({ ...input, traces: input.traces.slice(0, n) }).bytes.length <= cap);
  assert.ok(buildManifestV2({ ...input, traces: input.traces.slice(0, n + 1) }).bytes.length > cap);
  assert.equal(MAX_MANIFEST_BYTES, 1024 * 1024);
});
