/**
 * Unit tests for ChannelPool (#546).
 *
 * Uses real Keypair.random() channels, an in-memory journal, and a
 * minimal fake rpc.Server that returns a fixed sequence number.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { ChannelPool, type ChannelJournal } from "./channels.js";

// ── helpers ────────────────────────────────────────────────────────────────

interface JournalRecord {
  id: string;
  stage: string;
  source?: string;
  sequence?: string;
}

function makeJournal(): ChannelJournal & { records: JournalRecord[] } {
  const records: JournalRecord[] = [];
  return {
    records,
    async write(r) {
      records.push(r);
    },
  };
}

/** Fake server that returns a fixed sequence for every getAccount call. */
function makeServer(sequence = 100n) {
  const calls: string[] = [];
  return {
    calls,
    getAccount: async (address: string) => {
      calls.push(address);
      return {
        sequenceNumber: () => String(sequence),
        balances: [{ asset_type: "native" as const, balance: "10.0000000" }],
      };
    },
  };
}

function makePool(count = 1, server?: ReturnType<typeof makeServer>, journal?: ChannelJournal) {
  const secrets = Array.from({ length: count }, () => Keypair.random().secret());
  const srv = server ?? makeServer();
  const jrn = journal ?? makeJournal();
  const pool = ChannelPool.fromSecrets(secrets, srv as never, jrn);
  return { pool, secrets, srv, jrn: jrn as ReturnType<typeof makeJournal> };
}

// ── tests ──────────────────────────────────────────────────────────────────

test("first acquire resyncs from getAccount (sequence N → lease N+1)", async () => {
  const { pool, srv } = makePool(1, makeServer(42n));
  const ctrl = new AbortController();
  const lease = await pool.acquire("intent-1", ctrl.signal);
  assert.equal(lease.sequence, 43n); // 42 + 1
  assert.equal(srv.calls.length, 1);
  lease.release("unused");
});

test("two concurrent acquires on a one-channel pool: second resolves only after first release", async () => {
  const { pool } = makePool(1);
  const ctrl = new AbortController();

  const lease1 = await pool.acquire("intent-a", ctrl.signal);

  let resolved = false;
  const lease2Promise = pool.acquire("intent-b", ctrl.signal).then((l) => {
    resolved = true;
    return l;
  });

  // After a tick, intent-b should still be waiting.
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(resolved, false, "second acquire must not resolve while first lease is held");

  lease1.release("applied");

  const lease2 = await lease2Promise;
  assert.equal(resolved, true, "second acquire resolves once first is released");
  lease2.release("unused");
});

test("two channels: concurrent acquires get different addresses", async () => {
  const { pool } = makePool(2);
  const ctrl = new AbortController();

  const [l1, l2] = await Promise.all([
    pool.acquire("intent-1", ctrl.signal),
    pool.acquire("intent-2", ctrl.signal),
  ]);

  assert.notEqual(l1.channel.address, l2.channel.address, "each lease must hold a distinct channel");
  l1.release("applied");
  l2.release("applied");
});

test("release('applied') advances nextSeq; next lease gets sequence + 1", async () => {
  const { pool } = makePool(1, makeServer(10n));
  const ctrl = new AbortController();

  const l1 = await pool.acquire("first", ctrl.signal);
  assert.equal(l1.sequence, 11n);
  l1.release("applied");

  const l2 = await pool.acquire("second", ctrl.signal);
  assert.equal(l2.sequence, 12n, "applied must advance nextSeq by 1");
  l2.release("unused");
});

test("release('unused') keeps the sequence and journals an expired record", async () => {
  const journal = makeJournal();
  const { pool } = makePool(1, makeServer(5n), journal);
  const ctrl = new AbortController();

  const l1 = await pool.acquire("intent-x", ctrl.signal);
  const seq = l1.sequence;
  l1.release("unused");

  const l2 = await pool.acquire("intent-y", ctrl.signal);
  assert.equal(l2.sequence, seq, "unused must not advance the sequence");
  assert.ok(
    journal.records.some((r) => r.stage === "expired" && r.id === "intent-x"),
    "must journal an expired record for the unused lease",
  );
  l2.release("unused");
});

test("release('unknown') forces a resync on the next acquire", async () => {
  const srv = makeServer(20n);
  const { pool } = makePool(1, srv);
  const ctrl = new AbortController();

  const l1 = await pool.acquire("first", ctrl.signal);
  const callsAfterFirst = srv.calls.length;
  l1.release("unknown");

  const l2 = await pool.acquire("second", ctrl.signal);
  assert.ok(
    srv.calls.length > callsAfterFirst,
    "unknown must trigger a resync (extra getAccount call)",
  );
  l2.release("unused");
});

test("aborted signal while waiting rejects without holding a channel", async () => {
  const { pool } = makePool(1);
  const ctrl = new AbortController();

  // Acquire the only channel.
  const l1 = await pool.acquire("first", ctrl.signal);

  // A second caller with a signal that will be aborted.
  const ctrl2 = new AbortController();
  const pending = pool.acquire("second", ctrl2.signal);

  ctrl2.abort();

  await assert.rejects(pending, /aborted/, "must reject with an aborted error");

  l1.release("unused");
});

test("already-aborted signal rejects immediately", async () => {
  const { pool } = makePool(1);
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(pool.acquire("x", ctrl.signal), /aborted/);
});

test("all channels retired: acquire throws 'no active channel accounts'", async () => {
  const { pool } = makePool(1);
  const ctrl = new AbortController();
  for (const ch of pool.all()) {
    pool.retire(ch.address);
  }
  await assert.rejects(pool.acquire("x", ctrl.signal), /no active channel accounts/);
});

test("journal receives a 'reserved' record on successful acquire", async () => {
  const journal = makeJournal();
  const { pool } = makePool(1, undefined, journal);
  const ctrl = new AbortController();

  const lease = await pool.acquire("my-intent", ctrl.signal);
  const reserved = journal.records.find((r) => r.stage === "reserved" && r.id === "my-intent");
  assert.ok(reserved, "must write a reserved record");
  assert.ok(reserved?.source, "reserved record must include the channel address");
  lease.release("unused");
});

test("release is idempotent: calling twice has no side effects", async () => {
  const journal = makeJournal();
  const { pool } = makePool(1, undefined, journal);
  const ctrl = new AbortController();

  const lease = await pool.acquire("idem", ctrl.signal);
  lease.release("applied");
  const countAfterFirst = journal.records.length;
  lease.release("applied"); // second call must be a no-op
  assert.equal(journal.records.length, countAfterFirst, "second release must not write extra records");
});

test("recover() resyncs all channels from getAccount", async () => {
  const srv = makeServer(99n);
  const { pool } = makePool(2, srv);

  await pool.recover();
  assert.equal(srv.calls.length, 2, "recover must call getAccount for each channel");

  const ctrl = new AbortController();
  const lease = await pool.acquire("after-recover", ctrl.signal);
  assert.equal(lease.sequence, 100n);
  lease.release("unused");
});

test("isBusy returns true while lease is held, false after release", async () => {
  const { pool } = makePool(1);
  const ctrl = new AbortController();
  const lease = await pool.acquire("busy-test", ctrl.signal);
  assert.equal(pool.isBusy(lease.channel.address), true);
  lease.release("applied");
  assert.equal(pool.isBusy(lease.channel.address), false);
});
