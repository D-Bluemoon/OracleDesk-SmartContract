/**
 * Strict decoders for market-core ledger entries (#495). Every field must be
 * present with the on-chain type; anything else is a DecodeError so a bad
 * entry excludes its market instead of silently trading wrong data.
 */
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { ChainMarket, MarketStatus } from "./types.js";

export class DecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecodeError";
  }
}

const CATEGORIES = ["Crypto", "Macro", "Geopolitics", "Sports", "Culture", "Other"];

export function decodeAddress(v: xdr.ScVal): string {
  if (v.switch() !== xdr.ScValType.scvAddress()) throw new DecodeError("expected address");
  return Address.fromScAddress(v.address()).toString();
}

/** Soroban enum encoding: vec whose first element is the variant tag symbol. */
export function decodeEnumTag(v: xdr.ScVal): { tag: string; args: xdr.ScVal[] } {
  if (v.switch() !== xdr.ScValType.scvVec()) throw new DecodeError("expected enum vector");
  const parts = v.vec();
  const head = parts?.[0];
  if (!head || head.switch() !== xdr.ScValType.scvSymbol()) throw new DecodeError("expected enum tag symbol");
  return { tag: head.sym().toString(), args: (parts ?? []).slice(1) };
}

export function decodeMarket(id: bigint, data: xdr.LedgerEntryData): ChainMarket {
  const map = entryMap(data, `market ${id}`);
  return {
    marketId: id,
    creator: decodeAddress(field(map, "creator")),
    questionHash: bytesHex(field(map, "question_hash"), "question_hash"),
    resolutionHash: bytesHex(field(map, "resolution_hash"), "resolution_hash"),
    metaUri: str(field(map, "meta_uri"), "meta_uri"),
    category: decodeCategory(field(map, "category")),
    closeTime: integer(field(map, "close_time"), "close_time"),
    feeBps: u32(field(map, "fee_bps"), "fee_bps"),
    status: decodeStatus(field(map, "status")),
    reserveYes: integer(field(map, "reserve_yes"), "reserve_yes"),
    reserveNo: integer(field(map, "reserve_no"), "reserve_no"),
    setsMinted: integer(field(map, "sets_minted"), "sets_minted"),
    feesAccrued: integer(field(map, "fees_accrued"), "fees_accrued"),
    lpClaimed: bool(field(map, "lp_claimed"), "lp_claimed"),
    closed: false,
  };
}

export function decodeSettle(data: xdr.LedgerEntryData): boolean {
  return bool(field(entryMap(data, "settle"), "closed"), "closed");
}

export function decodePosition(data: xdr.LedgerEntryData): { yes: bigint; no: bigint } {
  const map = entryMap(data, "position");
  return { yes: integer(field(map, "yes"), "yes"), no: integer(field(map, "no"), "no") };
}

function decodeStatus(v: xdr.ScVal): MarketStatus {
  const { tag, args } = decodeEnumTag(v);
  if (tag === "Open") return "open";
  if (tag === "Void") return "void";
  if (tag === "Resolved") {
    const outcome = args[0];
    if (!outcome) throw new DecodeError("Resolved status is missing its outcome");
    const inner = decodeEnumTag(outcome);
    if (inner.tag === "Yes") return "resolved_yes";
    if (inner.tag === "No") return "resolved_no";
    throw new DecodeError(`unknown outcome ${inner.tag}`);
  }
  throw new DecodeError(`unknown status ${tag}`);
}

function decodeCategory(v: xdr.ScVal): string {
  const { tag } = decodeEnumTag(v);
  if (!CATEGORIES.includes(tag)) throw new DecodeError(`unknown category ${tag}`);
  return tag;
}

function entryMap(data: xdr.LedgerEntryData, what: string): xdr.ScMapEntry[] {
  if (data.switch() !== xdr.LedgerEntryType.contractData()) throw new DecodeError(`${what}: not a contract-data entry`);
  const val = data.contractData().val();
  if (val.switch() !== xdr.ScValType.scvMap()) throw new DecodeError(`${what}: expected map entry`);
  return val.map() ?? [];
}

function field(map: xdr.ScMapEntry[], name: string): xdr.ScVal {
  const entry = map.find((e) => e.key().switch() === xdr.ScValType.scvSymbol() && e.key().sym().toString() === name);
  if (!entry) throw new DecodeError(`missing field ${name}`);
  return entry.val();
}

function str(v: xdr.ScVal, name: string): string {
  if (v.switch() !== xdr.ScValType.scvString()) throw new DecodeError(`${name}: expected string`);
  return v.str().toString();
}

function bool(v: xdr.ScVal, name: string): boolean {
  if (v.switch() !== xdr.ScValType.scvBool()) throw new DecodeError(`${name}: expected bool`);
  return v.b();
}

function u32(v: xdr.ScVal, name: string): number {
  if (v.switch() !== xdr.ScValType.scvU32()) throw new DecodeError(`${name}: expected u32`);
  return v.u32();
}

function integer(v: xdr.ScVal, name: string): bigint {
  let n: unknown;
  try {
    n = scValToNative(v);
  } catch {
    throw new DecodeError(`${name}: not an integer`);
  }
  if (typeof n !== "bigint") throw new DecodeError(`${name}: expected u64/i128`);
  return n;
}

function bytesHex(v: xdr.ScVal, name: string): string {
  if (v.switch() !== xdr.ScValType.scvBytes()) throw new DecodeError(`${name}: expected bytes`);
  return Buffer.from(v.bytes()).toString("hex");
}
