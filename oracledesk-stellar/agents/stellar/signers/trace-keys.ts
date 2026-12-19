/**
 * Agent trace signing-key lifecycle manager (#354):
 *   - Encrypted-at-rest file backend (scrypt + AES-256-GCM, 0600 perms)
 *   - Remote HTTP signer backend with domain-prefix checks
 *   - Persisted lifecycle state machine:
 *       generated -> registered -> active -> retiring -> retired | compromised
 *   - Scheduled overlap rotation (keeping active keys <= 3 before adding),
 *     startup reconciliation, and immediate compromise rotation/retirement.
 */

import {
  createCipheriv,
  createDecipheriv,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  createPrivateKey,
  createPublicKey,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const KEY_BIND_PREFIX = Buffer.from("oracledesk-agent-key-v1", "ascii");
export const TRACE_ATTESTATION_PREFIX = Buffer.from("oracledesk-trace-v1", "ascii");
export const MAX_ACTIVE_BEFORE_ROTATE = 3;
/** Mirrors the registry's MAX_AGENT_SIGNING_KEYS (#487). */
export const MAX_AGENT_SIGNING_KEYS = 4;

export type TraceKeyStatus =
  | "generated"
  | "registered"
  | "active"
  | "retiring"
  | "retired"
  | "compromised";

export interface TraceKeyRecord {
  keyId: string;
  publicKeyHex: string;
  status: TraceKeyStatus;
  generatedAt: number;
  registeredAt?: number;
  retireAfter?: number;
  retiredAt?: number;
  compromisedAt?: number;
}

export interface TraceKeyState {
  keys: TraceKeyRecord[];
  signer: string | null;
}

export interface TraceKeyBackend {
  generate(): Promise<{ keyId: string; publicKey: Uint8Array }>;
  signKeyBind(keyId: string, msg: Uint8Array): Promise<Uint8Array>;
  signAttestation(keyId: string, msg: Uint8Array): Promise<Uint8Array>;
  destroy(keyId: string): Promise<void>;
}

function assertDomainPrefix(msg: Uint8Array, prefix: Buffer, label: string): void {
  const buf = Buffer.from(msg);
  if (buf.length <= prefix.length || !buf.subarray(0, prefix.length).equals(prefix)) {
    throw new Error(`${label} payload missing required domain prefix`);
  }
}

interface EncryptedStoreFile {
  version: 1;
  saltHex: string;
  ivHex: string;
  tagHex: string;
  ciphertextHex: string;
}

interface PlainKeyEntry {
  publicKeyHex: string;
  privateKeyDerHex: string;
}

/**
 * Local file-backed trace key store encrypted at rest with scrypt + AES-256-GCM.
 */
export class FileTraceKeyBackend implements TraceKeyBackend {
  private readonly filePath: string;
  private readonly passphrase: string;
  private entries: Record<string, PlainKeyEntry>;

  constructor(filePath: string, passphrase: string) {
    if (!passphrase) throw new Error("passphrase is required for FileTraceKeyBackend");
    this.filePath = filePath;
    this.passphrase = passphrase;
    this.entries = this.load();
  }

  private load(): Record<string, PlainKeyEntry> {
    if (!existsSync(this.filePath)) return {};
    const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as EncryptedStoreFile;
    const key = scryptSync(this.passphrase, Buffer.from(parsed.saltHex, "hex"), 32);
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(parsed.ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(parsed.tagHex, "hex"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(parsed.ciphertextHex, "hex")),
      decipher.final(),
    ]);
    return JSON.parse(plaintext.toString("utf8")) as Record<string, PlainKeyEntry>;
  }

  private save(): void {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = scryptSync(this.passphrase, salt, 32);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(JSON.stringify(this.entries), "utf8")),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const payload: EncryptedStoreFile = {
      version: 1,
      saltHex: salt.toString("hex"),
      ivHex: iv.toString("hex"),
      tagHex: tag.toString("hex"),
      ciphertextHex: ciphertext.toString("hex"),
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(payload, null, 2), { mode: 0o600 });
    chmodSync(this.filePath, 0o600);
  }

  async generate(): Promise<{ keyId: string; publicKey: Uint8Array }> {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spki = publicKey.export({ format: "der", type: "spki" });
    const rawPub = spki.subarray(spki.length - 32);
    const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
    const keyId = randomBytes(8).toString("hex");
    this.entries[keyId] = {
      publicKeyHex: rawPub.toString("hex"),
      privateKeyDerHex: pkcs8.toString("hex"),
    };
    this.save();
    return { keyId, publicKey: new Uint8Array(rawPub) };
  }

  private signRaw(keyId: string, msg: Uint8Array): Uint8Array {
    const entry = this.entries[keyId];
    if (!entry) throw new Error(`Unknown trace key id: ${keyId}`);
    const priv = createPrivateKey({
      key: Buffer.from(entry.privateKeyDerHex, "hex"),
      format: "der",
      type: "pkcs8",
    });
    const sig = cryptoSign(null, Buffer.from(msg), priv);
    return new Uint8Array(sig);
  }

  async signKeyBind(keyId: string, msg: Uint8Array): Promise<Uint8Array> {
    assertDomainPrefix(msg, KEY_BIND_PREFIX, "signKeyBind");
    return this.signRaw(keyId, msg);
  }

  async signAttestation(keyId: string, msg: Uint8Array): Promise<Uint8Array> {
    assertDomainPrefix(msg, TRACE_ATTESTATION_PREFIX, "signAttestation");
    return this.signRaw(keyId, msg);
  }

  async destroy(keyId: string): Promise<void> {
    delete this.entries[keyId];
    this.save();
  }
}

export function verifyEd25519Raw(
  publicKey: Uint8Array,
  msg: Uint8Array,
  sig: Uint8Array
): boolean {
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  const keyObj = createPublicKey({
    key: Buffer.concat([spkiPrefix, Buffer.from(publicKey)]),
    format: "der",
    type: "spki",
  });
  return cryptoVerify(null, Buffer.from(msg), keyObj, Buffer.from(sig));
}

export interface TraceKeyRegistryAdapter {
  addSigningKey(publicKeyHex: string, proofSig: Uint8Array): Promise<void>;
  retireSigningKey(publicKeyHex: string): Promise<void>;
  getSigningKeys(): Promise<string[]>;
  getKeyAgent(publicKeyHex: string): Promise<string | null>;
  buildKeyBindMessage(publicKey: Uint8Array): Uint8Array;
}

export interface TraceKeyManagerOptions {
  agentAddress: string;
  backend: TraceKeyBackend;
  registry: TraceKeyRegistryAdapter;
  rotateAfterMs?: number;
  graceMs?: number;
  now?: () => number;
}

export class TraceKeyManager {
  private readonly agentAddress: string;
  private readonly backend: TraceKeyBackend;
  private readonly registry: TraceKeyRegistryAdapter;
  private readonly rotateAfterMs: number;
  private readonly graceMs: number;
  private readonly now: () => number;
  private state: TraceKeyState;

  constructor(options: TraceKeyManagerOptions, initialState?: TraceKeyState) {
    this.agentAddress = options.agentAddress;
    this.backend = options.backend;
    this.registry = options.registry;
    this.rotateAfterMs = options.rotateAfterMs ?? 30 * 24 * 60 * 60 * 1000;
    this.graceMs = options.graceMs ?? 60 * 60 * 1000;
    this.now = options.now ?? Date.now;
    this.state = initialState
      ? { keys: initialState.keys.map((k) => ({ ...k })), signer: initialState.signer }
      : { keys: [], signer: null };
  }

  getState(): TraceKeyState {
    return {
      keys: this.state.keys.map((k) => ({ ...k })),
      signer: this.state.signer,
    };
  }

  async registerNewKey(): Promise<TraceKeyRecord> {
    const activeCount = this.state.keys.filter(
      (k) => k.status === "active" || k.status === "retiring"
    ).length;
    if (activeCount >= MAX_ACTIVE_BEFORE_ROTATE + 1) {
      throw new Error("Cannot register new key while 4 keys are active; retire an older key first");
    }

    // #487: never bind a key while the agent has on-chain signing keys this
    // process does not hold — another runtime owns them and the shared
    // MAX_AGENT_SIGNING_KEYS=4 cap would be exhausted by both sides.
    const onChain = await this.registry.getSigningKeys();
    if (onChain.length >= MAX_AGENT_SIGNING_KEYS) {
      throw new Error(
        `SIGNING_KEY_CAP: agent already has ${onChain.length} bound signing keys (max ${MAX_AGENT_SIGNING_KEYS}); retire one first`,
      );
    }
    const known = new Set(this.state.keys.map((k) => k.publicKeyHex));
    const foreign = onChain.filter((pk) => !known.has(pk));
    if (foreign.length > 0) {
      throw new Error(
        `SIGNING_KEY_FOREIGN: agent already has ${foreign.length} on-chain signing key(s) not held by this process; refusing to register another`,
      );
    }

    const { keyId, publicKey } = await this.backend.generate();
    const publicKeyHex = Buffer.from(publicKey).toString("hex");
    const record: TraceKeyRecord = {
      keyId,
      publicKeyHex,
      status: "generated",
      generatedAt: this.now(),
    };
    this.state.keys.push(record);

    const msg = this.registry.buildKeyBindMessage(publicKey);
    const sig = await this.backend.signKeyBind(keyId, msg);
    if (!verifyEd25519Raw(publicKey, msg, sig)) {
      throw new Error("Proof-of-possession signature failed local verification");
    }

    await this.registry.addSigningKey(publicKeyHex, sig);
    record.status = "active";
    record.registeredAt = this.now();
    this.state.signer = publicKeyHex;
    return { ...record };
  }

  async reconcileOnStartup(acceptUnknown = false): Promise<void> {
    const onChain = new Set(await this.registry.getSigningKeys());
    const known = new Set(this.state.keys.map((k) => k.publicKeyHex));

    for (const pk of onChain) {
      if (!known.has(pk) && !acceptUnknown) {
        throw new Error(`Unknown on-chain signing key detected: ${pk}`);
      }
    }

    for (const rec of this.state.keys) {
      if (rec.status === "generated") {
        const owner = await this.registry.getKeyAgent(rec.publicKeyHex);
        if (owner === this.agentAddress) {
          rec.status = "active";
          rec.registeredAt = rec.registeredAt ?? this.now();
          this.state.signer = this.state.signer ?? rec.publicKeyHex;
        } else if (owner !== null) {
          rec.status = "compromised";
          rec.compromisedAt = this.now();
        }
      } else if ((rec.status === "active" || rec.status === "retiring") && !onChain.has(rec.publicKeyHex)) {
        rec.status = "retired";
        rec.retiredAt = this.now();
        if (this.state.signer === rec.publicKeyHex) this.state.signer = null;
      }
    }
  }

  async checkRotation(pendingSignedBy: Set<string> = new Set()): Promise<void> {
    const current = this.state.keys.find((k) => k.publicKeyHex === this.state.signer);
    if (!current) {
      await this.registerNewKey();
      return;
    }

    const ts = this.now();
    if (ts - (current.registeredAt ?? current.generatedAt) >= this.rotateAfterMs) {
      current.status = "retiring";
      current.retireAfter = ts + this.graceMs;
      await this.registerNewKey();
    }

    for (const rec of this.state.keys) {
      if (
        rec.status === "retiring" &&
        rec.retireAfter !== undefined &&
        ts >= rec.retireAfter &&
        !pendingSignedBy.has(rec.publicKeyHex)
      ) {
        await this.registry.retireSigningKey(rec.publicKeyHex);
        rec.status = "retired";
        rec.retiredAt = ts;
      }
    }
  }

  async compromise(publicKeyHex: string): Promise<{ replacement: TraceKeyRecord }> {
    const target = this.state.keys.find((k) => k.publicKeyHex === publicKeyHex);
    if (!target) throw new Error(`Key not found in local state: ${publicKeyHex}`);

    target.status = "compromised";
    target.compromisedAt = this.now();
    if (this.state.signer === publicKeyHex) this.state.signer = null;

    const replacement = await this.registerNewKey();
    await this.registry.retireSigningKey(publicKeyHex);
    target.retiredAt = this.now();
    await this.backend.destroy(target.keyId);
    return { replacement };
  }
}
