import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  generateSpecSalt,
  InvalidSpecError,
  toSpecV2Arg,
  validateSpecV2,
  type SpecV2Json,
} from "./spec.js";
import { MemorySpecStore, newStoredSpec } from "./spec-store.js";

const MARKET_CORE = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const PASSPHRASE = "Test SDF Network ; September 2015";
const SIGNER = Keypair.random().publicKey();

describe("V2 resolution spec & durable store (#364)", () => {
  it("encodes network_id and salt and rejects all-zero salt", () => {
    const salt = generateSpecSalt();
    const spec: SpecV2Json = {
      version: 2,
      networkPassphrase: PASSPHRASE,
      marketCore: MARKET_CORE,
      salt,
      rule: { mode: "signers", signers: [SIGNER], threshold: 1, disputeWindow: "600" },
    };

    const arg = toSpecV2Arg(spec);
    assert.equal(arg.version, 2);
    assert.deepEqual(arg.network_id, createHash("sha256").update(PASSPHRASE).digest());
    assert.deepEqual(arg.salt, Buffer.from(salt, "hex"));
    assert.equal(arg.rule.tag, "Signers");

    assert.throws(
      () => validateSpecV2({ ...spec, salt: "0".repeat(64) }),
      InvalidSpecError,
    );
  });

  it("persists V2 spec metadata and supports submitted -> revealed transitions", async () => {
    const store = new MemorySpecStore();
    const salt = generateSpecSalt();
    const commitment = "a".repeat(64);
    const rule = { mode: "signers" as const, signers: [SIGNER], threshold: 1, disputeWindow: "600" };
    const specV2: SpecV2Json = {
      version: 2,
      networkPassphrase: PASSPHRASE,
      marketCore: MARKET_CORE,
      salt,
      rule,
    };

    const entry = {
      ...newStoredSpec({
        commitment,
        spec: rule,
        questionHash: "11".repeat(32),
        closeTime: 2000n,
        now: 1000,
      }),
      version: 2 as const,
      salt,
      specV2,
    };
    await store.put(entry);
    await store.put({ ...entry, state: "submitted", updatedAt: 1001 });
    assert.equal((await store.byCommitment(commitment))?.state, "submitted");

    await store.put({ ...entry, state: "revealed", marketId: "42", updatedAt: 1002 });
    const revealed = await store.byCommitment(commitment);
    assert.equal(revealed?.state, "revealed");
    assert.equal(revealed?.version, 2);
    assert.equal(revealed?.salt, salt);
    assert.equal(revealed?.marketId, "42");
  });
});
