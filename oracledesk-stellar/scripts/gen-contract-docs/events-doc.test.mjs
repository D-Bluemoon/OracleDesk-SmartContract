// Checks docs/events.md rows that use a backticked snake_case prefix topic
// against the contract's interface.json (the wasm contractspecv0 manifest).
// A doc that claims a prefix, topic or topic order the manifest does not
// have fails here.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const STELLAR = join(HERE, "..", "..");

/** `## <Heading> Contract` -> interface.json package name. */
const SECTION_PACKAGES = new Map([
  ["Market-Core", "market-core"],
  ["Resolver", "resolver"],
  ["Treasury", "treasury"],
  ["Reasoning-Registry", "reasoning-registry"],
]);

const ROW_RE = /^\|\s*`([a-z0-9_]+)`\s*\|([^|]*)\|/;

/**
 * Extract the backticked-prefix rows of every converted section.
 * @returns {Map<string, Array<{prefix: string, topics: string[]}>>}
 */
export function parsePrefixRows(markdown) {
  const sections = new Map();
  let current = null;
  for (const line of markdown.split("\n")) {
    const heading = /^## (.+) Contract\s*$/.exec(line);
    if (heading) {
      current = SECTION_PACKAGES.get(heading[1]) ?? null;
      continue;
    }
    if (line.startsWith("## ")) current = null;
    if (!current) continue;
    const row = ROW_RE.exec(line);
    if (!row) continue;
    const cell = row[2].trim();
    const topics = cell === "—" || cell === "" ? [] : cell.split(",").map((s) => s.trim());
    if (!sections.has(current)) sections.set(current, []);
    sections.get(current).push({ prefix: row[1], topics });
  }
  return sections;
}

/**
 * Compare parsed rows against one contract's interface.json.
 * @returns {string[]} human-readable problems; empty when consistent.
 */
export function checkContract(rows, iface) {
  const problems = [];
  const byPrefix = new Map();
  for (const [name, entry] of Object.entries(iface.events ?? {})) {
    const prefix = entry?.spec?.prefix_topics?.[0];
    if (prefix) byPrefix.set(prefix, { name, spec: entry.spec });
  }
  const seen = new Set();
  for (const row of rows) {
    const found = byPrefix.get(row.prefix);
    if (!found) {
      problems.push(`unknown prefix topic \`${row.prefix}\` (not in interface.json)`);
      continue;
    }
    seen.add(row.prefix);
    const expected = (found.spec.params ?? [])
      .filter((p) => p.location === "topic_list")
      .map((p) => p.name);
    if (row.topics.join(",") !== expected.join(",")) {
      problems.push(
        `\`${row.prefix}\`: doc topics [${row.topics.join(", ")}] != manifest topics [${expected.join(", ")}]`,
      );
    }
  }
  // A converted section must document every event the contract has.
  for (const prefix of byPrefix.keys()) {
    if (!seen.has(prefix)) {
      problems.push(`\`${prefix}\` exists in interface.json but has no row in events.md`);
    }
  }
  return problems;
}

const eventsMd = readFileSync(join(STELLAR, "docs", "events.md"), "utf8");
const sections = parsePrefixRows(eventsMd);

test("events.md prefix rows exist for the converted sections", () => {
  assert.ok(sections.has("market-core"), "market-core section has no prefix rows");
});

for (const [pkg, rows] of sections) {
  test(`events.md rows match packages/bindings/${pkg}/interface.json`, () => {
    const iface = JSON.parse(
      readFileSync(join(STELLAR, "packages", "bindings", pkg, "interface.json"), "utf8"),
    );
    const problems = checkContract(rows, iface);
    assert.deepEqual(problems, []);
  });
}

test("a version topic the manifest does not have is rejected", () => {
  const iface = {
    events: {
      PoolRemainderClaimed: {
        spec: {
          prefix_topics: ["pool_remainder_claimed"],
          params: [
            { name: "market_id", location: "topic_list" },
            { name: "creator", location: "topic_list" },
            { name: "payout", location: "data" },
          ],
        },
      },
    },
  };
  const bad = [
    { prefix: "pool_remainder_claimed", topics: ["version", "market_id", "creator"] },
  ];
  const problems = checkContract(bad, iface);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /doc topics .* != manifest topics/);
});
