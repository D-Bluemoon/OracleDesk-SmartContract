import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

test("src is browser-safe: no node: builtins, Buffer, process, or require", () => {
  const files = readdirSync(SRC).filter((name) => name.endsWith(".ts"));
  assert.ok(files.length >= 6, `expected src modules, found ${files.length}`);
  for (const name of files) {
    const code = readFileSync(join(SRC, name), "utf8");
    assert.ok(!/["']node:/.test(code), `${name} references a node: builtin`);
    assert.ok(!/\bBuffer\b/.test(code), `${name} uses Buffer`);
    assert.ok(!/\bprocess\./.test(code), `${name} uses process`);
    assert.ok(!/\brequire\(/.test(code), `${name} uses require()`);
    assert.ok(!/\bconsole\./.test(code), `${name} uses console`);
  }
});
