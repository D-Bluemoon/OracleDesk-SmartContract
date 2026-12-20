import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { sha256 } from "../src/sha256.js";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

test("sha256 matches node:crypto on NIST vectors", () => {
  assert.equal(
    hex(sha256(new TextEncoder().encode("abc"))),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assert.equal(
    hex(sha256(new Uint8Array(0))),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
  assert.equal(
    hex(sha256(new Uint8Array(1_000_000).fill(0x61))),
    "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
  );
});

test("sha256 matches node:crypto on 100 random inputs", () => {
  for (let i = 0; i < 100; i++) {
    const data = randomBytes(Math.floor(Math.random() * 5000));
    assert.equal(
      hex(sha256(new Uint8Array(data))),
      createHash("sha256").update(data).digest("hex"),
      `random input ${i}`,
    );
  }
});
