import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  BPS,
  breakerAllows,
  buyWithinLimit,
  calcBuy,
  calcSell,
  calcSellShares,
  isqrt,
  MathError,
  mergeMax,
  mulDivCeil,
  mulDivFloor,
  priceAfter,
  priceYesBps,
  seedReserves,
  sellWithinLimit,
  settleUpper,
  settleValue,
  splitFee,
} from "../src/fpmm.js";
import { buildTree, proofFor, verifyInclusion } from "../src/merkle.js";
import { decisionHash, type DecisionAction } from "../src/decision.js";

interface FpmmVector {
  fn: string;
  args: Array<string | boolean>;
  ok?: Record<string, string>;
  err?: string;
}

test("fpmm.jsonl cross-language vectors match", () => {
  const lines = readFileSync(new URL("../vectors/fpmm.jsonl", import.meta.url), "utf8")
    .trim()
    .split("\n");
  for (const [i, line] of lines.entries()) {
    const c = JSON.parse(line) as FpmmVector;
    const a = c.args.map((x) => (typeof x === "string" && /^-?\d+$/.test(x) ? BigInt(x) : 0n));
    let actual: Record<string, string> | undefined;
    let error: string | undefined;
    try {
      switch (c.fn) {
      case "calc_buy": {
        const q = calcBuy(a[0], a[1], a[2], a[3]);
        actual = {
          shares_out: q.sharesOut.toString(),
          fee: q.fee.toString(),
          net: q.net.toString(),
          new_reserve_bought: q.newReserveBought.toString(),
          new_reserve_other: q.newReserveOther.toString(),
        };
        break;
      }
      case "calc_sell": {
        const q = calcSell(a[0], a[1], a[2], a[3]);
        actual = {
          shares_in: q.sharesIn.toString(),
          fee: q.fee.toString(),
          gross: q.gross.toString(),
          new_reserve_sold: q.newReserveSold.toString(),
          new_reserve_other: q.newReserveOther.toString(),
        };
        break;
      }
      case "calc_sell_shares": {
        const q = calcSellShares(a[0], a[1], a[2], a[3]);
        actual = {
          collateral_out: q.collateralOut.toString(),
          fee: q.fee.toString(),
          gross: q.gross.toString(),
          new_reserve_sold: q.newReserveSold.toString(),
          new_reserve_other: q.newReserveOther.toString(),
        };
        break;
      }
      case "seed_reserves": {
        const s = seedReserves(a[0], a[1]);
        actual = {
          reserve_yes: s.reserveYes.toString(),
          reserve_no: s.reserveNo.toString(),
          creator_yes: s.creatorYes.toString(),
          creator_no: s.creatorNo.toString(),
        };
        break;
      }
      case "mul_div_floor":
        actual = { value: mulDivFloor(a[0], a[1], a[2]).toString() };
        break;
      case "mul_div_ceil":
        actual = { value: mulDivCeil(a[0], a[1], a[2]).toString() };
        break;
      case "price_yes_bps":
        actual = { value: priceYesBps(a[0], a[1]).toString() };
        break;
      case "price_after": {
        const yes = c.args[0] === true || c.args[0] === "true" || c.args[0] === "yes";
        actual = { value: priceAfter(yes, a[1], a[2]).toString() };
        break;
      }
      case "buy_within_limit":
        actual = { value: buyWithinLimit(a[0], a[1], a[2]) ? "true" : "false" };
        break;
      case "sell_within_limit":
        actual = { value: sellWithinLimit(a[0], a[1], a[2]) ? "true" : "false" };
        break;
      case "settle_value":
        actual = {
          value: settleValue(String(c.args[0]) as "yes" | "no" | "void", a[1], a[2]).toString(),
        };
        break;
      case "settle_upper":
        actual = {
          value: settleUpper(String(c.args[0]) as "yes" | "no" | "void", a[1], a[2]).toString(),
        };
        break;
      case "merge_max":
        actual = { value: mergeMax(a[0], a[1]).toString() };
        break;
      case "split_fee": {
        const q = splitFee(a[0], a[1]);
        actual = { protocol: q.protocol.toString(), lp: q.lp.toString() };
        break;
      }
      case "breaker_allows":
        actual = { value: breakerAllows(a[0], a[1], a[2], a[3], a[4]).toString() };
        break;
      case "isqrt":
        actual = { value: isqrt(a[0]).toString() };
        break;
      default:
        throw new Error(`line ${i + 1}: unknown fn ${c.fn}`);
      }
    } catch (e) {
      if (!(e instanceof MathError)) throw e;
      error = e.message === "insufficient liquidity" ? "InsufficientLiquidity" : "InvalidInput";
    }
    const expected = c.ok ? { ok: c.ok } : { err: c.err };
    const got = error ? { err: error } : { ok: actual };
    assert.deepEqual(got, expected, `shared vector line ${i + 1} (${c.fn})`);
  }
  assert.equal(BPS, 10_000n);
});

test("vectors/fpmm.jsonl is byte-identical to scripts/fpmm-diff/vectors.jsonl", () => {
  const packaged = readFileSync(new URL("../vectors/fpmm.jsonl", import.meta.url));
  const original = readFileSync(
    new URL("../../../scripts/fpmm-diff/vectors.jsonl", import.meta.url),
  );
  assert.ok(packaged.equals(original), "packaged fpmm vectors drifted from scripts/fpmm-diff");
});

interface MerkleCase {
  index: number;
  trace_hash: string;
  proof: string[];
}

interface MerkleGroup {
  leaf_count: number;
  root: string;
  traces: string[];
  cases: MerkleCase[];
}

test("merkle-v1 golden vectors match tree, proof, and verification", () => {
  const vectors = JSON.parse(
    readFileSync(new URL("../vectors/merkle-v1.json", import.meta.url), "utf8"),
  ) as Record<string, MerkleGroup>;
  for (const [sizeStr, group] of Object.entries(vectors)) {
    assert.equal(group.leaf_count, Number(sizeStr));
    const tree = buildTree(group.traces);
    assert.equal(tree.root, group.root, `root mismatch for size ${sizeStr}`);
    for (const testCase of group.cases) {
      const generated = proofFor(tree, testCase.index);
      assert.deepEqual(
        generated,
        testCase.proof,
        `proof mismatch for size ${sizeStr} at ${testCase.index}`,
      );
      const verified = verifyInclusion(
        group.root,
        group.leaf_count,
        testCase.trace_hash,
        testCase.index,
        generated,
      );
      assert.equal(
        verified,
        true,
        `verifyInclusion failed for size ${sizeStr} at ${testCase.index}`,
      );
    }
  }
});

interface DecisionCase {
  name: string;
  market_id: string;
  action: DecisionAction;
  outcome_tag: number;
  amount: string;
  bound: string;
  limit_price_bps: number;
  deadline: string;
  hash: string;
}

test("decision-v1 golden vectors match decisionHash", () => {
  const vectors = JSON.parse(
    readFileSync(new URL("../vectors/decision-v1.json", import.meta.url), "utf8"),
  ) as {
    cases: DecisionCase[];
  };
  for (const c of vectors.cases) {
    assert.equal(
      decisionHash({
        marketId: BigInt(c.market_id),
        action: c.action,
        outcomeTag: c.outcome_tag,
        amount: BigInt(c.amount),
        bound: BigInt(c.bound),
        limitPriceBps: c.limit_price_bps,
        deadline: BigInt(c.deadline),
      }),
      c.hash,
      c.name,
    );
  }
});
