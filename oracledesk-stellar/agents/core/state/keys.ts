/**
 * Ledger-key builders and parsers for market-core state (#495).
 * Every read is addressed by an explicit key, and every returned entry is
 * matched back to its market by parsing `entry.key` — never by position.
 */
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";

export interface ParsedLedgerKey {
  kind: "Market" | "Settle" | "Position";
  id: bigint;
  holder?: string;
}

export function instanceKey(contract: string): xdr.LedgerKey {
  return contractDataKey(contract, xdr.ScVal.scvLedgerKeyContractInstance());
}

export function marketKey(contract: string, id: bigint): xdr.LedgerKey {
  return contractDataKey(contract, tagAndId("Market", id));
}

export function settleKey(contract: string, id: bigint): xdr.LedgerKey {
  return contractDataKey(contract, tagAndId("Settle", id));
}

export function positionKey(contract: string, id: bigint, holder: string): xdr.LedgerKey {
  return contractDataKey(
    contract,
    xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("Position"),
      xdr.ScVal.scvU64(xdr.Uint64.fromString(id.toString())),
      new Address(holder).toScVal(),
    ]),
  );
}

/** Identifies a returned entry by decoding its key; `undefined` for anything else. */
export function parseKey(k: xdr.LedgerKey): ParsedLedgerKey | undefined {
  if (k.switch() !== xdr.LedgerEntryType.contractData()) return undefined;
  const key = k.contractData().key();
  if (key.switch() !== xdr.ScValType.scvVec()) return undefined;
  const parts = key.vec();
  if (!parts) return undefined;
  const tag = parts[0];
  if (!tag || tag.switch() !== xdr.ScValType.scvSymbol()) return undefined;
  const name = tag.sym().toString();
  if (name !== "Market" && name !== "Settle" && name !== "Position") return undefined;
  const idVal = parts[1];
  if (!idVal || idVal.switch() !== xdr.ScValType.scvU64()) return undefined;
  const id = scValToNative(idVal);
  if (typeof id !== "bigint") return undefined;
  if (name === "Position") {
    const holder = parts[2];
    if (!holder || holder.switch() !== xdr.ScValType.scvAddress()) return undefined;
    return { kind: "Position", id, holder: Address.fromScAddress(holder.address()).toString() };
  }
  return { kind: name, id };
}

/**
 * NextId from a market-core contract-instance entry's storage map.
 * `undefined` when the entry is not an instance or carries no NextId.
 */
export function readNextIdFromInstance(data: xdr.LedgerEntryData): bigint | undefined {
  if (data.switch() !== xdr.LedgerEntryType.contractData()) return undefined;
  const val = data.contractData().val();
  if (val.switch() !== xdr.ScValType.scvContractInstance()) return undefined;
  const storage = val.instance().storage();
  if (!storage) return undefined;
  for (const entry of storage) {
    const key = entry.key();
    if (key.switch() !== xdr.ScValType.scvVec()) continue;
    const parts = key.vec();
    const head = parts?.[0];
    if (!head || head.switch() !== xdr.ScValType.scvSymbol() || head.sym().toString() !== "NextId") continue;
    const next = entry.val();
    if (next.switch() !== xdr.ScValType.scvU64()) return undefined;
    const id = scValToNative(next);
    return typeof id === "bigint" ? id : undefined;
  }
  return undefined;
}

function tagAndId(tag: "Market" | "Settle", id: bigint): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(tag), xdr.ScVal.scvU64(xdr.Uint64.fromString(id.toString()))]);
}

function contractDataKey(contract: string, key: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}
