import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { canonicalize } from "../src/canonical.js";

interface CanonicalCase {
  name: string;
  input?: unknown;
  bigintInput?: string;
  canonical: string;
}

test("canonical-v1 golden vectors", () => {
  const doc = JSON.parse(
    readFileSync(new URL("../vectors/canonical-v1.json", import.meta.url), "utf8"),
  ) as {
    cases: CanonicalCase[];
  };
  assert.ok(doc.cases.length >= 10);
  for (const c of doc.cases) {
    const value = c.bigintInput !== undefined ? BigInt(c.bigintInput) : c.input;
    assert.equal(canonicalize(value), c.canonical, c.name);
  }
});

test("bigint and string forms canonicalize identically", () => {
  assert.equal(canonicalize(1n), canonicalize("1"));
});

test("negative zero canonicalizes like zero", () => {
  assert.equal(canonicalize(-0), "0");
  assert.equal(canonicalize(-0), canonicalize(0));
});
