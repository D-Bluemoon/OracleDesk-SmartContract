#!/usr/bin/env node
// Keeps the generated copy at agents/core/fpmm.ts in sync with the source of
// truth in packages/core/src/fpmm.ts (the Frontend/Backend repos sync that
// file separately, so its bytes must stay stable).
//
// Usage:
//   node scripts/sync-core-copies.mjs          rewrite the generated copy
//   node scripts/sync-core-copies.mjs --check  exit 1 on drift, 0 when in sync

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = join(root, "packages", "core", "src", "fpmm.ts");
const targetPath = join(root, "agents", "core", "fpmm.ts");
const HEADER = "// Generated from packages/core/src/fpmm.ts; do not edit\n";

const expected = HEADER + readFileSync(sourcePath, "utf8");
const check = process.argv.includes("--check");

console.log(
  `sync-core-copies: packages/core/src/fpmm.ts -> agents/core/fpmm.ts${check ? " (--check)" : ""}`,
);

let current;
try {
  current = readFileSync(targetPath, "utf8");
} catch {
  console.error(`sync-core-copies: missing generated copy ${targetPath}`);
  process.exit(1);
}

if (current === expected) {
  console.log("sync-core-copies: in sync");
  process.exit(0);
}

if (check) {
  console.error(
    "sync-core-copies: drift detected between packages/core/src/fpmm.ts and agents/core/fpmm.ts",
  );
  console.error("sync-core-copies: run `node scripts/sync-core-copies.mjs` to regenerate the copy");
  process.exit(1);
}

writeFileSync(targetPath, expected);
console.log("sync-core-copies: regenerated agents/core/fpmm.ts");
