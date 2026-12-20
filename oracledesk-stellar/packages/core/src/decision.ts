import { concat, toHex, utf8 } from "./hex.js";
import { sha256 } from "./sha256.js";

export const DECISION_DOMAIN = "oracledesk.decision.v1";

export type DecisionAction = "buy" | "sell" | "create_market";

export interface DecisionHashArgs {
  marketId: bigint;
  action: DecisionAction;
  outcomeTag?: number;
  amount: bigint;
  bound: bigint;
  limitPriceBps: number;
  deadline: bigint;
}

function u64be(value: bigint): Uint8Array {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) throw new Error("u64 out of range");
  const out = new Uint8Array(8);
  let v = value;
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function u32be(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error("u32 out of range");
  }
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function i128be(value: bigint): Uint8Array {
  // Two's complement, so the range is exactly Rust's i128.
  if (value < -(1n << 127n) || value > (1n << 127n) - 1n) throw new Error("i128 out of range");
  let unsigned = value < 0n ? value + (1n << 128n) : value;
  const out = new Uint8Array(16);
  for (let i = 15; i >= 0; i--) {
    out[i] = Number(unsigned & 0xffn);
    unsigned >>= 8n;
  }
  return out;
}

export function decisionHash(args: DecisionHashArgs): string {
  const actionTags: Record<DecisionAction, number> = { buy: 2, sell: 3, create_market: 4 };
  return toHex(
    sha256(
      concat(
        utf8(DECISION_DOMAIN),
        u64be(args.marketId),
        u32be(actionTags[args.action]),
        u32be(args.outcomeTag ?? 0),
        i128be(args.amount),
        i128be(args.bound),
        u32be(args.limitPriceBps),
        u64be(args.deadline),
      ),
    ),
  );
}

export function decisionHashBuy(args: {
  marketId: bigint;
  outcome: "Yes" | "No";
  collateralIn: bigint;
  minSharesOut: bigint;
  limitPriceBps: number;
  deadline: bigint;
}): string {
  return decisionHash({
    marketId: args.marketId,
    action: "buy",
    outcomeTag: args.outcome === "Yes" ? 0 : 1,
    amount: args.collateralIn,
    bound: args.minSharesOut,
    limitPriceBps: args.limitPriceBps,
    deadline: args.deadline,
  });
}

export function decisionHashSell(args: {
  marketId: bigint;
  outcome: "Yes" | "No";
  collateralOut: bigint;
  maxSharesIn: bigint;
  limitPriceBps: number;
  deadline: bigint;
}): string {
  return decisionHash({
    marketId: args.marketId,
    action: "sell",
    outcomeTag: args.outcome === "Yes" ? 0 : 1,
    amount: args.collateralOut,
    bound: args.maxSharesIn,
    limitPriceBps: args.limitPriceBps,
    deadline: args.deadline,
  });
}
