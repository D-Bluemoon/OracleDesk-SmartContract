import assert from "node:assert/strict";
import test from "node:test";
import { Address, xdr } from "@stellar/stellar-sdk";
import { ChainStateReader, type ChainStateReaderOptions } from "./reader.js";
import {
  ACCOUNT,
  MARKET,
  TREASURY,
  fakeServer,
  i128,
  instanceEntry,
  marketFields,
  marketOf,
  positionOf,
  resolved,
  settleOf,
  withField,
  withoutField,
} from "./testing.js";

function reader(opts: Partial<ChainStateReaderOptions>): ChainStateReader {
  return new ChainStateReader({
    marketContractId: MARKET,
    portfolioContractId: TREASURY,
    readView: async () => 42n,
    ...opts,
  });
}

test("readSnapshot enumerates markets 0..NextId-1 from the instance entry", async () => {
  const entries = [instanceEntry(3n)];
  for (let id = 0n; id < 3n; id++) entries.push(marketOf(id), settleOf(id));
  const { server } = fakeServer({ entries });
  const snapshot = await reader({ server }).readSnapshot();
  assert.deepEqual([...snapshot.markets.keys()], [0n, 1n, 2n]);
  assert.equal(snapshot.errors.filter((e) => e.scope === "market-enum").length, 0);
});

test("entries returned in reverse order still label markets by their key", async () => {
  const entries = [];
  for (let id = 0n; id < 3n; id++) entries.push(marketOf(id), settleOf(id));
  const { server } = fakeServer({ entries });
  const snapshot = await reader({ server }).readSnapshot({ ids: [0n, 1n, 2n] });
  assert.deepEqual([...snapshot.markets.keys()], [0n, 1n, 2n]);
  for (let id = 0n; id < 3n; id++) {
    const m = snapshot.markets.get(id);
    assert.equal(m?.marketId, id);
    assert.equal(m?.metaUri, `ipfs://m${id}`);
  }
});

test("a treasury-created (contract) creator decodes", async () => {
  const fields = withField(marketFields(0n), "creator", xdr.ScVal.scvAddress(new Address(TREASURY).toScAddress()));
  const { server } = fakeServer({ entries: [marketOf(0n, fields), settleOf(0n)] });
  const snapshot = await reader({ server }).readSnapshot({ ids: [0n] });
  assert.equal(snapshot.markets.get(0n)?.creator, TREASURY);
});

test("an archived market is excluded with a market-archived error", async () => {
  const { server } = fakeServer({ entries: [marketOf(1n, undefined, 50), settleOf(1n)] });
  const snapshot = await reader({ server }).readSnapshot({ ids: [1n] });
  assert.equal(snapshot.markets.size, 0);
  const err = snapshot.errors.find((e) => e.scope === "market-archived");
  assert.equal(err?.marketId, 1n);
});

test("an unknown status tag is a decode error and excludes the market", async () => {
  const fields = withField(marketFields(0n), "status", xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Pending")]));
  const { server } = fakeServer({ entries: [marketOf(0n, fields), settleOf(0n)] });
  const snapshot = await reader({ server }).readSnapshot({ ids: [0n] });
  assert.equal(snapshot.markets.size, 0);
  const err = snapshot.errors.find((e) => e.scope === "market-decode");
  assert.equal(err?.marketId, 0n);
  assert.ok(err?.message.includes("unknown status Pending"));
});

test("a missing Settle entry means closed:false with no error", async () => {
  const { server } = fakeServer({ entries: [instanceEntry(1n), marketOf(0n)] });
  const snapshot = await reader({ server }).readSnapshot();
  assert.equal(snapshot.markets.get(0n)?.closed, false);
  assert.deepEqual(snapshot.errors, []);
});

test("keys are read in bounded chunks", async () => {
  const entries = [instanceEntry(250n)];
  for (let id = 0n; id < 250n; id++) entries.push(marketOf(id), settleOf(id), positionOf(id, 1n, 2n));
  const { server, calls } = fakeServer({ entries });
  const snapshot = await reader({ server, stateKeysPerCall: 100 }).readSnapshot();
  assert.equal(snapshot.markets.size, 250);
  assert.ok(calls.length >= 8, `expected chunked calls, got ${JSON.stringify(calls)}`);
  assert.ok(calls.every((n) => n <= 100), `per-call keys must stay <= 100: ${JSON.stringify(calls)}`);
});

test("a latest-ledger spread beyond maxLedgerDrift marks the snapshot inconsistent", async () => {
  const entries = [instanceEntry(2n)];
  for (let id = 0n; id < 2n; id++) entries.push(marketOf(id), settleOf(id), positionOf(id, 1n, 1n));
  const { server } = fakeServer({ entries, latestLedger: (call) => (call <= 1 ? 100 : 105) });
  const snapshot = await reader({ server, stateKeysPerCall: 3, maxLedgerDrift: 2 }).readSnapshot();
  assert.deepEqual(snapshot.ledgers, { min: 100, max: 105 });
  assert.equal(snapshot.consistent, false);
});

test("ledgerCloseTime comes from getLedgers, and is undefined with an error when it fails", async () => {
  const ok = fakeServer({ entries: [instanceEntry(1n), marketOf(0n), settleOf(0n)] });
  const good = await reader({ server: ok.server }).readSnapshot();
  assert.equal(good.ledgerCloseTime, 1_700_000_123n);

  const bad = fakeServer({ entries: [instanceEntry(1n), marketOf(0n), settleOf(0n)], closeTime: "fail" });
  const failed = await reader({ server: bad.server }).readSnapshot();
  assert.equal(failed.ledgerCloseTime, undefined);
  assert.ok(failed.errors.some((e) => e.scope === "ledger-time"));
});

test("positions populate portfolio.positions; absent positions are omitted", async () => {
  const entries = [instanceEntry(2n), marketOf(0n), settleOf(0n), positionOf(0n, 10n, 20n), marketOf(1n), settleOf(1n)];
  const { server } = fakeServer({ entries });
  const snapshot = await reader({ server }).readSnapshot();
  assert.deepEqual(snapshot.portfolio.positions.get(0n), { yes: 10n, no: 20n });
  assert.equal(snapshot.portfolio.positions.has(1n), false);
});

test("availableCapital comes from the readView treasury view", async () => {
  const seen: Array<[string, string]> = [];
  const { server } = fakeServer({ entries: [instanceEntry(1n), marketOf(0n), settleOf(0n)] });
  const snapshot = await reader({
    server,
    readView: async (contractId, method) => {
      seen.push([contractId, method]);
      return 42n;
    },
  }).readSnapshot();
  assert.equal(snapshot.portfolio.availableCapital, 42n);
  assert.equal(snapshot.portfolio.treasury, TREASURY);
  assert.deepEqual(seen, [[TREASURY, "available_capital"]]);
});

test("enumeration falls back to marketCount, else reports market-enum", async () => {
  const { server } = fakeServer({ entries: [marketOf(0n), settleOf(0n), marketOf(1n), settleOf(1n)] });
  const withFallback = await reader({ server, marketCount: async () => 2n }).readSnapshot();
  assert.deepEqual([...withFallback.markets.keys()], [0n, 1n]);

  const { server: bare } = fakeServer({ entries: [] });
  const failed = await reader({ server: bare }).readSnapshot();
  assert.equal(failed.markets.size, 0);
  assert.ok(failed.errors.some((e) => e.scope === "market-enum"));
});

test("resolved markets and settle closure decode together", async () => {
  const fields = withField(marketFields(7n), "status", resolved("No"));
  const { server } = fakeServer({ entries: [marketOf(7n, fields), settleOf(7n, true)] });
  const snapshot = await reader({ server }).readSnapshot({ ids: [7n] });
  const m = snapshot.markets.get(7n);
  assert.equal(m?.status, "resolved_no");
  assert.equal(m?.closed, true);
  assert.equal(m?.creator, ACCOUNT);
  assert.equal(m?.reserveYes, 1_000_000n);
  assert.equal(m?.feeBps, 30);
});

test("a missing Market entry is reported once per market", async () => {
  const { server } = fakeServer({ entries: [settleOf(4n)] });
  const snapshot = await reader({ server }).readSnapshot({ ids: [4n] });
  assert.equal(snapshot.markets.size, 0);
  const missing = snapshot.errors.filter((e) => e.scope === "market-missing");
  assert.equal(missing.length, 1);
  assert.equal(missing[0]?.marketId, 4n);
});

test("category, open status and integer fields round-trip", async () => {
  const fields = withField(withField(marketFields(2n), "category", xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Geopolitics")])), "reserve_yes", i128(99n));
  const { server } = fakeServer({ entries: [marketOf(2n, fields), settleOf(2n)] });
  const snapshot = await reader({ server }).readSnapshot({ ids: [2n] });
  const m = snapshot.markets.get(2n);
  assert.equal(m?.category, "Geopolitics");
  assert.equal(m?.status, "open");
  assert.equal(m?.reserveYes, 99n);
});

test("a dropped market field is a decode error, not silent defaults", async () => {
  const fields = withoutField(marketFields(0n), "lp_claimed");
  const { server } = fakeServer({ entries: [marketOf(0n, fields), settleOf(0n)] });
  const snapshot = await reader({ server }).readSnapshot({ ids: [0n] });
  assert.equal(snapshot.markets.size, 0);
  const err = snapshot.errors.find((e) => e.scope === "market-decode");
  assert.ok(err?.message.includes("lp_claimed"));
});
