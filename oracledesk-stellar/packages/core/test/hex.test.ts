import assert from "node:assert/strict";
import test from "node:test";
import { constantTimeEqualHex, fromHex, toHex, utf8, concat } from "../src/hex.js";

test("constantTimeEqualHex returns false on length mismatch", () => {
  assert.equal(constantTimeEqualHex("aa", "aabb"), false);
  assert.equal(constantTimeEqualHex("", "aa"), false);
  assert.equal(constantTimeEqualHex("abcdef", "abcde"), false);
});

test("constantTimeEqualHex compares equal and unequal strings of the same length", () => {
  assert.equal(constantTimeEqualHex("deadbeef", "deadbeef"), true);
  assert.equal(constantTimeEqualHex("DeadBeef", "deadbeef"), true);
  assert.equal(constantTimeEqualHex("deadbeef", "deadbeea"), false);
  assert.equal(constantTimeEqualHex("", ""), true);
});

test("toHex and fromHex round-trip", () => {
  assert.equal(toHex(new Uint8Array([0xde, 0xad, 0xbe, 0xef])), "deadbeef");
  assert.deepEqual(fromHex("deadbeef"), new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  assert.deepEqual(fromHex(""), new Uint8Array(0));
});

test("fromHex rejects bad input", () => {
  assert.throws(() => fromHex("abc"), /odd-length/);
  assert.throws(() => fromHex("zz"), /invalid hex/);
  assert.throws(() => fromHex("0g"), /invalid hex/);
});

test("utf8 encodes and concat joins parts", () => {
  assert.deepEqual(utf8("hi"), new Uint8Array([0x68, 0x69]));
  assert.deepEqual(concat(new Uint8Array([1]), new Uint8Array([2, 3])), new Uint8Array([1, 2, 3]));
  assert.deepEqual(concat(), new Uint8Array(0));
});
