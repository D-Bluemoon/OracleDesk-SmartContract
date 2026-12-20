import { concat, fromHex, toHex, utf8 } from "./hex.js";
import { sha256 } from "./sha256.js";

/**
 * Deterministic JSON encoding: object keys sorted recursively, no
 * insignificant whitespace. Arrays keep their given order (order is
 * significant there). This must stay byte-for-byte stable over time —
 * changing it changes every future trace's hash relative to past ones, so
 * treat it as part of the public interface, not an implementation detail.
 */
export function canonicalize(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

function sortKeysDeep(value: unknown): unknown {
  // JSON has no bigint literal; stringify it explicitly rather than
  // letting JSON.stringify throw. Traces regularly carry stroop amounts.
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

export function hashTrace(trace: unknown): string {
  return toHex(sha256(utf8(canonicalize(trace))));
}

/**
 * Domain tag for trace commitments. Must match `COMMIT_DOMAIN_TAG` in
 * contracts/reasoning-registry/src/lib.rs byte-for-byte; the shared golden
 * vector in trace.test.ts and the Rust tests keeps the two from drifting.
 */
export const COMMIT_DOMAIN_TAG = "oracledesk.trace.commit.v1";

function hex32(value: string, name: string): Uint8Array {
  const normalized = value.toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`${name} must be 32 bytes of hex`);
  }
  return fromHex(normalized);
}

/**
 * Commitment the agent records before acting:
 * `sha256(COMMIT_DOMAIN_TAG || trace_hash || salt)`, as lowercase hex. It
 * fixes the trace content without revealing it until `reveal_trace`.
 */
export function commitmentFor(hashHex: string, saltHex: string): string {
  return toHex(
    sha256(concat(utf8(COMMIT_DOMAIN_TAG), hex32(hashHex, "trace hash"), hex32(saltHex, "salt"))),
  );
}
