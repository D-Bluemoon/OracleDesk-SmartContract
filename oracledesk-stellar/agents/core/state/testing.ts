/**
 * Hand-built XDR fixtures for the state-reader tests (#495): real ledger
 * keys, entry data and a fake RPC that answers key-addressed reads in a
 * deliberately shuffled order so position-based pairing would fail.
 */
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import type { Api } from "@stellar/stellar-sdk/rpc";
import type { Server as StellarServer } from "@stellar/stellar-sdk/rpc";
import { instanceKey, marketKey, positionKey, settleKey } from "./keys.js";

export const MARKET = StrKey.encodeContract(Buffer.alloc(32, 3));
export const TREASURY = StrKey.encodeContract(Buffer.alloc(32, 4));
export const ACCOUNT = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));

export const OPEN = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Open")]);

export function resolved(outcome: "Yes" | "No"): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Resolved"), xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(outcome)])]);
}

export function i128(n: bigint): xdr.ScVal {
  return xdr.ScVal.scvI128(
    new xdr.Int128Parts({
      hi: xdr.Int64.fromString((n >> 64n).toString()),
      lo: xdr.Uint64.fromString((n & 0xffff_ffff_ffff_ffffn).toString()),
    }),
  );
}

export function mapOf(pairs: ReadonlyArray<readonly [string, xdr.ScVal]>): xdr.ScVal {
  return xdr.ScVal.scvMap(pairs.map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v })));
}

export function entryFromKey(lk: xdr.LedgerKey, val: xdr.ScVal, liveUntilLedgerSeq?: number): Api.LedgerEntryResult {
  const cd = lk.contractData();
  return {
    key: lk,
    val: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0),
        contract: cd.contract(),
        key: cd.key(),
        durability: cd.durability(),
        val,
      }),
    ),
    lastModifiedLedgerSeq: 1,
    ...(liveUntilLedgerSeq !== undefined ? { liveUntilLedgerSeq } : {}),
  };
}

export function marketFields(id: bigint): Array<readonly [string, xdr.ScVal]> {
  return [
    ["creator", xdr.ScVal.scvAddress(new Address(ACCOUNT).toScAddress())],
    ["question_hash", xdr.ScVal.scvBytes(Buffer.alloc(32, 1))],
    ["resolution_hash", xdr.ScVal.scvBytes(Buffer.alloc(32, 2))],
    ["meta_uri", xdr.ScVal.scvString(`ipfs://m${id}`)],
    ["category", xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Crypto")])],
    ["close_time", xdr.ScVal.scvU64(xdr.Uint64.fromString("2000000000"))],
    ["fee_bps", xdr.ScVal.scvU32(30)],
    ["status", OPEN],
    ["reserve_yes", i128(1_000_000n)],
    ["reserve_no", i128(2_000_000n)],
    ["sets_minted", i128(500n)],
    ["fees_accrued", i128(7n)],
    ["lp_claimed", xdr.ScVal.scvBool(false)],
  ];
}

export function withField(
  pairs: ReadonlyArray<readonly [string, xdr.ScVal]>,
  name: string,
  val: xdr.ScVal,
): Array<readonly [string, xdr.ScVal]> {
  return pairs.map(([k, v]) => (k === name ? ([name, val] as const) : ([k, v] as const)));
}

export function withoutField(pairs: ReadonlyArray<readonly [string, xdr.ScVal]>, name: string): Array<readonly [string, xdr.ScVal]> {
  return pairs.filter(([k]) => k !== name);
}

export function marketOf(id: bigint, fields?: ReadonlyArray<readonly [string, xdr.ScVal]>, liveUntil?: number): Api.LedgerEntryResult {
  return entryFromKey(marketKey(MARKET, id), mapOf(fields ?? marketFields(id)), liveUntil);
}

export function settleOf(id: bigint, closed = false, liveUntil?: number): Api.LedgerEntryResult {
  return entryFromKey(settleKey(MARKET, id), mapOf([["closed", xdr.ScVal.scvBool(closed)]]), liveUntil);
}

export function positionOf(id: bigint, yes: bigint, no: bigint, liveUntil?: number): Api.LedgerEntryResult {
  return entryFromKey(positionKey(MARKET, id, TREASURY), mapOf([["yes", i128(yes)], ["no", i128(no)]]), liveUntil);
}

export function instanceEntry(nextId: bigint): Api.LedgerEntryResult {
  return entryFromKey(
    instanceKey(MARKET),
    xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 9)),
        storage: [
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("NextId")]),
            val: xdr.ScVal.scvU64(xdr.Uint64.fromString(nextId.toString())),
          }),
        ],
      }),
    ),
  );
}

export interface FakeServerOptions {
  entries: Api.LedgerEntryResult[];
  /** Per-call latestLedger (call index includes the instance read). */
  latestLedger?: number | ((call: number) => number);
  closeTime?: string | "fail";
}

/** Key-addressed fake RPC: responses are reversed relative to the request. */
export function fakeServer(opts: FakeServerOptions): { server: StellarServer; calls: number[] } {
  const store = new Map<string, Api.LedgerEntryResult>();
  for (const e of opts.entries) store.set(e.key.toXDR("base64"), e);
  const calls: number[] = [];
  const latest = opts.latestLedger ?? 100;
  const server = {
    getLedgerEntries: async (...keys: xdr.LedgerKey[]): Promise<Api.GetLedgerEntriesResponse> => {
      const call = calls.length;
      calls.push(keys.length);
      const entries = keys
        .map((k) => store.get(k.toXDR("base64")))
        .filter((e): e is Api.LedgerEntryResult => e !== undefined)
        .reverse();
      return { entries, latestLedger: typeof latest === "function" ? latest(call) : latest };
    },
    getLedgers: async (): Promise<Api.GetLedgersResponse> => {
      if (opts.closeTime === "fail") throw new Error("getLedgers unavailable");
      return { ledgers: [{ ledgerCloseTime: opts.closeTime ?? "1700000123" }] } as Api.GetLedgersResponse;
    },
  } as unknown as StellarServer;
  return { server, calls };
}
