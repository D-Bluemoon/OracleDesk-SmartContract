import assert from "node:assert/strict";
import test from "node:test";
import { Address, xdr } from "@stellar/stellar-sdk";
import { DecodeError, decodeAddress, decodeEnumTag, decodeMarket, decodePosition, decodeSettle } from "./decode.js";
import { instanceKey, marketKey, parseKey, positionKey, readNextIdFromInstance, settleKey } from "./keys.js";
import {
  ACCOUNT,
  MARKET,
  TREASURY,
  entryFromKey,
  instanceEntry,
  marketFields,
  marketOf,
  positionOf,
  resolved,
  settleOf,
  withField,
  withoutField,
} from "./testing.js";

function expectDecodeError(fn: () => unknown): DecodeError {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof DecodeError, `expected DecodeError, got ${String(e)}`);
    return e;
  }
  return assert.fail("expected DecodeError");
}

test("decodeMarket reads every field from a full market entry", () => {
  const m = decodeMarket(7n, marketOf(7n).val);
  assert.equal(m.marketId, 7n);
  assert.equal(m.creator, ACCOUNT);
  assert.equal(m.questionHash, Buffer.alloc(32, 1).toString("hex"));
  assert.equal(m.resolutionHash, Buffer.alloc(32, 2).toString("hex"));
  assert.equal(m.metaUri, "ipfs://m7");
  assert.equal(m.category, "Crypto");
  assert.equal(m.closeTime, 2_000_000_000n);
  assert.equal(m.feeBps, 30);
  assert.equal(m.status, "open");
  assert.equal(m.reserveYes, 1_000_000n);
  assert.equal(m.reserveNo, 2_000_000n);
  assert.equal(m.setsMinted, 500n);
  assert.equal(m.feesAccrued, 7n);
  assert.equal(m.lpClaimed, false);
  assert.equal(m.closed, false);
});

test("decodeMarket maps Resolved(No), Resolved(Yes) and Void statuses", () => {
  const no = decodeMarket(1n, marketOf(1n, withField(marketFields(1n), "status", resolved("No"))).val);
  assert.equal(no.status, "resolved_no");
  const yes = decodeMarket(2n, marketOf(2n, withField(marketFields(2n), "status", resolved("Yes"))).val);
  assert.equal(yes.status, "resolved_yes");
  const voided = marketOf(3n, withField(marketFields(3n), "status", xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Void")])));
  assert.equal(decodeMarket(3n, voided.val).status, "void");
});

test("decodeMarket rejects unknown status tags, unknown categories and missing fields", () => {
  const badStatus = marketOf(1n, withField(marketFields(1n), "status", xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Pending")])));
  expectDecodeError(() => decodeMarket(1n, badStatus.val));

  const badCategory = marketOf(2n, withField(marketFields(2n), "category", xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Weather")])));
  expectDecodeError(() => decodeMarket(2n, badCategory.val));

  const missing = marketOf(3n, withoutField(marketFields(3n), "reserve_no"));
  const err = expectDecodeError(() => decodeMarket(3n, missing.val));
  assert.ok(err.message.includes("reserve_no"));
});

test("decodeMarket rejects non-map values and non-contract-data entries", () => {
  const notMap = entryFromKey(marketKey(MARKET, 4n), xdr.ScVal.scvU64(xdr.Uint64.fromString("1")));
  expectDecodeError(() => decodeMarket(4n, notMap.val));
  const ttl = xdr.LedgerEntryData.ttl(new xdr.TtlEntry({ keyHash: Buffer.alloc(32, 5), liveUntilLedgerSeq: 100 }));
  expectDecodeError(() => decodeMarket(4n, ttl));
});

test("decodeAddress handles account and contract addresses", () => {
  assert.equal(decodeAddress(xdr.ScVal.scvAddress(new Address(ACCOUNT).toScAddress())), ACCOUNT);
  assert.equal(decodeAddress(xdr.ScVal.scvAddress(new Address(TREASURY).toScAddress())), TREASURY);
  expectDecodeError(() => decodeAddress(xdr.ScVal.scvSymbol("nope")));
});

test("decodeEnumTag reads unit and tuple enum vectors", () => {
  assert.deepEqual(decodeEnumTag(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Open")])), { tag: "Open", args: [] });
  const tuple = decodeEnumTag(resolved("Yes"));
  assert.equal(tuple.tag, "Resolved");
  assert.equal(tuple.args.length, 1);
  assert.equal(decodeEnumTag(tuple.args[0]!).tag, "Yes");
  expectDecodeError(() => decodeEnumTag(xdr.ScVal.scvSymbol("Open")));
  expectDecodeError(() => decodeEnumTag(xdr.ScVal.scvVec([])));
});

test("decodeSettle reads the closed flag and rejects non-maps", () => {
  assert.equal(decodeSettle(settleOf(1n, true).val), true);
  assert.equal(decodeSettle(settleOf(2n, false).val), false);
  const notMap = entryFromKey(settleKey(MARKET, 3n), xdr.ScVal.scvBool(true));
  expectDecodeError(() => decodeSettle(notMap.val));
});

test("decodePosition reads yes/no balances and requires both fields", () => {
  assert.deepEqual(decodePosition(positionOf(1n, 5n, 9n).val), { yes: 5n, no: 9n });
  const missingNo = entryFromKey(
    positionKey(MARKET, 2n, TREASURY),
    xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("yes"), val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString("0"), lo: xdr.Uint64.fromString("1") })) })]),
  );
  const err = expectDecodeError(() => decodePosition(missingNo.val));
  assert.ok(err.message.includes("no"));
});

test("parseKey identifies Market, Settle and Position keys and rejects the rest", () => {
  assert.deepEqual(parseKey(marketKey(MARKET, 9n)), { kind: "Market", id: 9n });
  assert.deepEqual(parseKey(settleKey(MARKET, 9n)), { kind: "Settle", id: 9n });
  assert.deepEqual(parseKey(positionKey(MARKET, 9n, TREASURY)), { kind: "Position", id: 9n, holder: TREASURY });
  assert.equal(parseKey(instanceKey(MARKET)), undefined);
  const accountKey = xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32, 1)) }),
  );
  assert.equal(parseKey(accountKey), undefined);
});

test("readNextIdFromInstance digs NextId out of instance storage", () => {
  assert.equal(readNextIdFromInstance(instanceEntry(42n).val), 42n);
  const noNextId = entryFromKey(
    instanceKey(MARKET),
    xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 9)),
        storage: [new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Paused")]), val: xdr.ScVal.scvBool(true) })],
      }),
    ),
  );
  assert.equal(readNextIdFromInstance(noNextId.val), undefined);
  assert.equal(readNextIdFromInstance(settleOf(1n).val), undefined);
});
