import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { FileTraceKeyStore, KekRing, KeyConflictError, MemoryTraceKeyStore } from "./key-store.js";

const HASH = "a1".repeat(32);
const kek1 = randomBytes(32);
const kek2 = randomBytes(32);
const rec = (key: Uint8Array) => ({ key, cid: "bafkreitest", depositedBy: "GAGENT" });

async function withDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "x402-keys-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("rejects non-hex and path-traversal trace hashes", async () => {
  await withDir(async (dir) => {
    const store = new FileTraceKeyStore(dir, new KekRing({ k1: kek1 }, "k1"));
    for (const bad of ["../../etc/passwd", "A1".repeat(32), "a1".repeat(31), `${"a1".repeat(31)}/x`]) {
      await assert.rejects(store.put(bad, rec(randomBytes(32))), /64 lowercase hex/);
      await assert.rejects(store.get(bad), /64 lowercase hex/);
    }
    await assert.rejects(new MemoryTraceKeyStore().put("../x", rec(randomBytes(32))), /64 lowercase hex/);
  });
});

test("stores keys with mode 0600 in 0700 directories and reads them back", async () => {
  await withDir(async (dir) => {
    const store = new FileTraceKeyStore(dir, new KekRing({ k1: kek1 }, "k1"));
    const key = randomBytes(32);
    await store.put(HASH, rec(key));
    const file = join(dir, HASH.slice(0, 2), `${HASH}.key`);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, HASH.slice(0, 2)))).mode & 0o777, 0o700);
    assert.deepEqual(Buffer.from((await store.get(HASH))!.key), key);
    assert.equal((await readFile(file, "utf8")).includes(key.toString("hex")), false);
    assert.equal(await store.exists("b2".repeat(32)), false);
  });
});

test("concurrent puts of different keys produce exactly one winner", async () => {
  await withDir(async (dir) => {
    const store = new FileTraceKeyStore(dir, new KekRing({ k1: kek1 }, "k1"));
    const keys = Array.from({ length: 8 }, () => randomBytes(32));
    const results = await Promise.allSettled(keys.map((k) => store.put(HASH, rec(k))));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    for (const r of results) {
      if (r.status === "rejected") assert.ok(r.reason instanceof KeyConflictError);
    }
    const winner = (await store.get(HASH))!.key;
    assert.ok(keys.some((k) => Buffer.from(winner).equals(k)));
    // No temp files left behind.
    assert.deepEqual(await readdir(join(dir, HASH.slice(0, 2))), [`${HASH}.key`]);
  });
});

test("re-putting the same key is idempotent", async () => {
  await withDir(async (dir) => {
    const store = new FileTraceKeyStore(dir, new KekRing({ k1: kek1 }, "k1"));
    const key = randomBytes(32);
    await store.put(HASH, rec(key));
    await store.put(HASH, rec(key));
    assert.deepEqual(Buffer.from((await store.get(HASH))!.key), key);
  });
});

test("KEK ring: old records stay readable after rotating the active KEK", async () => {
  await withDir(async (dir) => {
    const key = randomBytes(32);
    await new FileTraceKeyStore(dir, new KekRing({ k1: kek1 }, "k1")).put(HASH, rec(key));
    const rotated = new FileTraceKeyStore(dir, new KekRing({ k1: kek1, k2: kek2 }, "k2"));
    assert.deepEqual(Buffer.from((await rotated.get(HASH))!.key), key);
    const other = "c3".repeat(32);
    await rotated.put(other, rec(randomBytes(32)));
    const raw = JSON.parse(await readFile(join(dir, "c3", `${other}.key`), "utf8"));
    assert.equal(raw.kek_id, "k2");
    await assert.rejects(new FileTraceKeyStore(dir, new KekRing({ k2: kek2 }, "k2")).get(HASH), /unknown KEK id: k1/);
  });
});

test("KekRing.fromEnv parses X402_KEKS and validates the active id", () => {
  const ring = KekRing.fromEnv(`k1:${kek1.toString("base64")}, k2:${kek2.toString("base64")}`, "k2");
  assert.equal(ring.active, "k2");
  assert.throws(() => KekRing.fromEnv(`k1:${kek1.toString("base64")}`, "k9"), /not in the ring/);
  assert.throws(() => KekRing.fromEnv(`k1:${Buffer.alloc(16).toString("base64")}`, "k1"), /32 bytes/);
});
