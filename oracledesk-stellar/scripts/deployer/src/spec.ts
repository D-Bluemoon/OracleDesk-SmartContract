import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { StrKey, xdr } from "@stellar/stellar-sdk";
import * as contract from "@stellar/stellar-sdk/contract";
import type { ArgValue, ContractName, ContractSpec } from "./manifest.ts";

const PLACEHOLDER_CONTRACT = StrKey.encodeContract(Buffer.alloc(32));

/** Loads a contract `Spec` from a local wasm artifact (#477). */
export function specFromWasmFile(path: string): contract.Spec {
  return contract.Spec.fromWasm(readFileSync(path));
}

export function specForContract(
  name: ContractName,
  spec: ContractSpec,
  baseDir: string
): contract.Spec {
  return specFromWasmFile(resolve(baseDir, spec.wasm));
}

export interface ArgIssue {
  contract: ContractName;
  name: string;
  problem: "missing" | "unknown" | "type" | "wasm";
  detail: string;
}

const T = xdr.ScSpecType;

function isWide(type: xdr.ScSpecTypeDef): boolean {
  const v = type.switch().value;
  return (
    v === T.scSpecTypeU64().value ||
    v === T.scSpecTypeI64().value ||
    v === T.scSpecTypeU128().value ||
    v === T.scSpecTypeI128().value ||
    v === T.scSpecTypeU256().value ||
    v === T.scSpecTypeI256().value ||
    v === T.scSpecTypeTimepoint().value ||
    v === T.scSpecTypeDuration().value
  );
}

function isNumericString(v: unknown): boolean {
  return typeof v === "string" && /^-?\d+$/.test(v.trim());
}

/**
 * Validates one manifest arg value against a spec type, in the CLI's spec-JSON
 * shape: unions are `{ "<Variant>": value }` (or `{ "<Variant>": [v1, ...] }`
 * for tuple variants), structs are plain objects, options are `null` or the
 * inner value, and 64/128-bit ints are decimal strings (never JS numbers).
 */
function checkValue(
  value: ArgValue,
  type: xdr.ScSpecTypeDef,
  path: string,
  spec: contract.Spec,
  seen: Set<string>,
  issues: ArgIssue[],
  contract: ContractName
): void {
  const fail = (detail: string) =>
    issues.push({ contract, name: path, problem: "type", detail });
  const v = type.switch().value;

  if (v === T.scSpecTypeOption().value) {
    if (value === null || value === undefined) return;
    checkValue(value, type.option().valueType(), path, spec, seen, issues, contract);
    return;
  }
  if (value === undefined || value === null) {
    fail("value is required (use null only for option types)");
    return;
  }
  if (isWide(type)) {
    if (typeof value === "number" || typeof value === "bigint") {
      fail("use a decimal string for 64/128-bit values, not a JS number");
    } else if (typeof value !== "string" || !isNumericString(value)) {
      fail(`expected a decimal integer string, got ${JSON.stringify(value)}`);
    }
    return;
  }
  switch (v) {
    case T.scSpecTypeBool().value:
      if (typeof value !== "boolean") fail("expected boolean");
      return;
    case T.scSpecTypeVoid().value:
      return;
    case T.scSpecTypeU32().value:
    case T.scSpecTypeI32().value:
      if (typeof value !== "number" || !Number.isInteger(value)) fail("expected integer");
      return;
    case T.scSpecTypeAddress().value:
    case T.scSpecTypeSymbol().value:
    case T.scSpecTypeBytesN().value:
    case T.scSpecTypeString().value:
      if (typeof value !== "string") fail(`expected string, got ${typeof value}`);
      return;
    case T.scSpecTypeVec().value:
      if (!Array.isArray(value)) {
        fail("expected array");
        return;
      }
      value.forEach((item, i) =>
        checkValue(item, type.vec().elementType(), `${path}[${i}]`, spec, seen, issues, contract)
      );
      return;
    case T.scSpecTypeTuple().value:
      if (!Array.isArray(value)) {
        fail("expected array");
        return;
      }
      type
        .tuple()
        .valueTypes()
        .forEach((t, i) => checkValue(value[i], t, `${path}[${i}]`, spec, seen, issues, contract));
      return;
    case T.scSpecTypeMap().value:
      if (typeof value !== "object" || Array.isArray(value)) {
        fail("expected object of key/value pairs");
        return;
      }
      for (const [k, val] of Object.entries(value)) {
        checkValue(k, type.map().keyType(), `${path}.${k}.key`, spec, seen, issues, contract);
        checkValue(val, type.map().valueType(), `${path}.${k}.value`, spec, seen, issues, contract);
      }
      return;
    case T.scSpecTypeResult().value:
      checkValue(value, type.result().okType(), path, spec, seen, issues, contract);
      return;
    case T.scSpecTypeUdt().value: {
      const name = type.udt().name().toString();
      if (seen.has(name)) return;
      seen.add(name);
      const entry = spec.findEntry(name);
      if (entry.switch().value === xdr.ScSpecEntryKind.scSpecEntryUdtStructV0().value) {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          fail("expected object");
          return;
        }
        const obj = value as Record<string, ArgValue>;
        for (const field of entry.udtStructV0().fields()) {
          const fname = field.name().toString();
          checkValue(
            obj[fname],
            field.type(),
            `${path}.${fname}`,
            spec,
            seen,
            issues,
            contract
          );
        }
      } else if (entry.switch().value === xdr.ScSpecEntryKind.scSpecEntryUdtUnionV0().value) {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          fail("expected { \"<Variant>\": value } union object");
          return;
        }
        const keys = Object.keys(value as object);
        if (keys.length !== 1) {
          fail("union value must have exactly one variant key");
          return;
        }
        const variant = keys[0]!;
        const caseEntry = entry
          .udtUnionV0()
          .cases()
          .find((c) => c.tupleCase().name().toString() === variant);
        if (!caseEntry) {
          fail(`unknown union variant '${variant}'`);
          return;
        }
        const inner = (value as Record<string, ArgValue>)[variant];
        const types = caseEntry.tupleCase().type();
        if (types.length === 0) return;
        if (types.length === 1) {
          checkValue(inner, types[0]!, `${path}.${variant}`, spec, seen, issues, contract);
        } else if (Array.isArray(inner)) {
          types.forEach((t, i) =>
            checkValue(inner[i], t, `${path}.${variant}[${i}]`, spec, seen, issues, contract)
          );
        } else {
          fail(`variant '${variant}' takes ${types.length} values`);
        }
      }
      return;
    }
    default:
      return;
  }
}

/**
 * Validates manifest args against the contract's `__constructor` spec:
 * missing inputs, unknown keys and per-value type errors (#477).
 */
export function checkConstructorArgs(
  name: ContractName,
  spec: contract.Spec,
  args: Record<string, ArgValue>
): ArgIssue[] {
  const issues: ArgIssue[] = [];
  let fn: xdr.ScSpecFunctionV0;
  try {
    fn = spec.getFunc("__constructor");
  } catch {
    return [{ contract: name, name: "", problem: "type", detail: "spec has no __constructor" }];
  }
  const declared = fn.inputs().map((i) => i.name().toString());
  for (const n of declared) {
    if (!(n in args)) {
      issues.push({ contract: name, name: n, problem: "missing", detail: "required constructor arg" });
    }
  }
  for (const n of Object.keys(args)) {
    if (!declared.includes(n)) {
      issues.push({ contract: name, name: n, problem: "unknown", detail: "not a __constructor input" });
    }
  }
  const declaredSet = new Set(declared);
  for (const input of fn.inputs()) {
    const iname = input.name().toString();
    if (!declaredSet.has(iname) || !(iname in args)) continue;
    checkValue(args[iname]!, input.type(), iname, spec, new Set(), issues, name);
  }
  return issues;
}

/** Replaces unresolved `${...}` refs with a placeholder contract id for type checks. */
function probeArgs(args: Record<string, ArgValue>): Record<string, unknown> {
  const subst = (v: ArgValue): unknown => {
    if (typeof v === "string") {
      return /^\$\{(contracts|identities)\.[a-z_]+\}$/.test(v) ? PLACEHOLDER_CONTRACT : v;
    }
    if (Array.isArray(v)) return v.map(subst);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x)]));
    }
    return v;
  };
  return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, subst(v)]));
}

/**
 * sha256 over the canonical XDR of the constructor args encoded from the
 * *manifest* values (`${...}` refs substituted by a placeholder contract id),
 * stored in `contracts_meta[name].constructor_args_sha256` so later runs
 * detect manifest drift. Because refs are placeholders, the hash is stable
 * across deploy order and does not depend on resolved contract ids.
 */
export function constructorArgsSha256(
  spec: contract.Spec,
  manifestArgs: Record<string, ArgValue>
): string {
  const scvals = spec.funcArgsToScVals(
    "__constructor",
    probeArgs(manifestArgs) as Record<string, unknown>
  );
  const vec = xdr.ScVal.scvVec(scvals);
  return createHash("sha256").update(vec.toXDR()).digest("hex");
}
