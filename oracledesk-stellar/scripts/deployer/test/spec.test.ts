import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkConstructorArgs,
  constructorArgsSha256,
  specForContract,
} from "../src/spec.ts";
import { loadManifest, parseManifest, type ContractName } from "../src/manifest.ts";

const BASE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const WASM = (name: string) =>
  resolve(BASE_DIR, "target/wasm32v1-none/release", `${name}.wasm`);
const HAVE_WASM =
  existsSync(WASM("market_core")) &&
  existsSync(WASM("treasury")) &&
  existsSync(WASM("reasoning_registry"));

const MANIFEST_PATH = resolve(BASE_DIR, "deployments/testnet.manifest.json");
const manifest = existsSync(MANIFEST_PATH) ? loadManifest(MANIFEST_PATH) : undefined;

function specFor(name: ContractName) {
  const spec = manifest!.contracts[name]!;
  return specForContract(name, spec, BASE_DIR);
}

describe("constructor arg spec checks (#477)", { skip: !HAVE_WASM || !manifest }, () => {
  it("checked-in manifest passes checkConstructorArgs for every contract", () => {
    assert.ok(manifest, "deployments/testnet.manifest.json must exist");
    for (const name of Object.keys(manifest.contracts) as ContractName[]) {
      const issues = checkConstructorArgs(name, specFor(name), manifest.contracts[name]!.args ?? {});
      assert.deepEqual(issues, [], `${name}: ${JSON.stringify(issues)}`);
    }
  });

  it("missing required arg produces a 'missing' issue", () => {
    const spec = specFor("reasoning_registry");
    const { market_core: _omit, ...args } = manifest!.contracts.reasoning_registry!.args;
    const issues = checkConstructorArgs("reasoning_registry", spec, args);
    assert.ok(issues.some((i) => i.problem === "missing" && i.name === "market_core"));
  });

  it("unknown arg produces an 'unknown' issue", () => {
    const spec = specFor("market_core");
    const issues = checkConstructorArgs("market_core", spec, {
      ...manifest!.contracts.market_core!.args,
      foo: "bar",
    });
    assert.ok(issues.some((i) => i.problem === "unknown" && i.name === "foo"));
  });

  it("non-numeric wide int produces a 'type' issue", () => {
    const spec = specFor("treasury");
    const issues = checkConstructorArgs("treasury", spec, {
      ...manifest!.contracts.treasury!.args,
      max_trade: "not-a-number",
    });
    assert.ok(issues.some((i) => i.problem === "type" && i.name === "max_trade"));
  });

  it("creation_policy object encodes to a stable constructor args hash", () => {
    const spec = specFor("treasury");
    const args = manifest!.contracts.treasury!.args;
    const hash = constructorArgsSha256(spec, args);
    assert.match(hash, /^[0-9a-f]{64}$/);
    // Deterministic: same manifest args -> same hash.
    assert.equal(constructorArgsSha256(spec, args), hash);
    // Editing a value changes the hash (manifest-drift detection).
    const drifted = {
      ...args,
      creation_policy: {
        ...(args["creation_policy"] as Record<string, unknown>),
        max_markets_per_window: 21,
      },
    };
    assert.notEqual(constructorArgsSha256(spec, drifted), hash);
  });

  it("test_oracle enum base arg encodes", () => {
    const name = "test_oracle" as ContractName;
    if (!manifest!.contracts[name]) return;
    const spec = specFor(name);
    const issues = checkConstructorArgs(name, spec, manifest!.contracts[name]!.args ?? {});
    assert.deepEqual(issues, []);
    assert.match(constructorArgsSha256(spec, manifest!.contracts[name]!.args ?? {}), /^[0-9a-f]{64}$/);
  });
});
