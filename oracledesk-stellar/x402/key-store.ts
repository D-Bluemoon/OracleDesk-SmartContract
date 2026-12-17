import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";

export interface KeyRecord {
  traceHash: string;
  key: Uint8Array;
  cid: string;
  depositedBy: string;
  depositedAt: number;
}

export interface TraceKeyStore {
  /** Write-once. Re-putting the same key is a no-op; a different key throws `KeyConflictError`. */
  put(traceHash: string, rec: Omit<KeyRecord, "depositedAt" | "traceHash">): Promise<void>;
  get(traceHash: string): Promise<KeyRecord | undefined>;
  exists(traceHash: string): Promise<boolean>;
}

export class KeyConflictError extends Error {}

const HASH_RE = /^[0-9a-f]{64}$/;
const KEK_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

/** Rejects anything but 32-byte lowercase hex, so a hash can never escape the store directory. */
export function assertTraceHash(traceHash: string): string {
  if (typeof traceHash !== "string" || !HASH_RE.test(traceHash)) {
    throw new Error("traceHash must be 64 lowercase hex characters");
  }
  return traceHash;
}

/**
 * Key-encryption keys by id. New records are wrapped with `active`; records
 * are unwrapped with the KEK named in their `kek_id`, so KEKs can be rotated.
 */
export class KekRing {
  private readonly keks = new Map<string, Buffer>();

  constructor(entries: Record<string, Uint8Array>, readonly active: string) {
    for (const [id, kek] of Object.entries(entries)) {
      if (!KEK_ID_RE.test(id)) throw new Error(`invalid KEK id: ${id}`);
      if (kek.length !== 32) throw new Error(`KEK ${id} must be exactly 32 bytes`);
      this.keks.set(id, Buffer.from(kek));
    }
    if (!this.keks.has(active)) throw new Error(`active KEK ${active} is not in the ring`);
  }

  /** Parses `X402_KEKS="kid1:base64,kid2:base64"` and `X402_KEK_ACTIVE`. */
  static fromEnv(keks: string | undefined, active: string | undefined): KekRing {
    if (!keks || !active) throw new Error("X402_KEKS and X402_KEK_ACTIVE are required");
    const entries: Record<string, Uint8Array> = {};
    for (const part of keks.split(",").map((p) => p.trim()).filter(Boolean)) {
      const sep = part.indexOf(":");
      if (sep <= 0) throw new Error("X402_KEKS entries must be kid:base64");
      entries[part.slice(0, sep)] = Buffer.from(part.slice(sep + 1), "base64");
    }
    return new KekRing(entries, active);
  }

  get(id: string): Buffer {
    const kek = this.keks.get(id);
    if (!kek) throw new Error(`unknown KEK id: ${id}`);
    return kek;
  }
}

interface WrappedRecord {
  v: 2;
  kek_id: string;
  iv: string;
  auth_tag: string;
  ct: string;
  cid: string;
  deposited_by: string;
  deposited_at: number;
}

/** Wraps a data key; the trace hash is bound as AAD so records cannot be swapped between hashes. */
export function wrapKey(
  ring: KekRing,
  traceHash: string,
  rec: Omit<KeyRecord, "depositedAt" | "traceHash">,
  depositedAt = Date.now(),
): WrappedRecord {
  if (rec.key.length !== 32) throw new Error("data key must be 32 bytes");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", ring.get(ring.active), iv);
  cipher.setAAD(Buffer.from(traceHash, "utf8"));
  const ct = Buffer.concat([cipher.update(rec.key), cipher.final()]);
  return {
    v: 2,
    kek_id: ring.active,
    iv: iv.toString("hex"),
    auth_tag: cipher.getAuthTag().toString("hex"),
    ct: ct.toString("hex"),
    cid: rec.cid,
    deposited_by: rec.depositedBy,
    deposited_at: depositedAt,
  };
}

export function unwrapKey(ring: KekRing, traceHash: string, wrapped: WrappedRecord): KeyRecord {
  if (wrapped.v !== 2) throw new Error("unsupported key record version");
  const decipher = createDecipheriv("aes-256-gcm", ring.get(wrapped.kek_id), Buffer.from(wrapped.iv, "hex"));
  decipher.setAAD(Buffer.from(traceHash, "utf8"));
  decipher.setAuthTag(Buffer.from(wrapped.auth_tag, "hex"));
  const key = Buffer.concat([decipher.update(Buffer.from(wrapped.ct, "hex")), decipher.final()]);
  return {
    traceHash,
    key: new Uint8Array(key),
    cid: wrapped.cid,
    depositedBy: wrapped.deposited_by,
    depositedAt: wrapped.deposited_at,
  };
}

function sameKey(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function isErrno(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException)?.code === code;
}

/**
 * File-backed escrow: one `0600` file per trace under `rootDir/<shard>/`.
 * Writes go to a unique temp file that is fsynced and then hard-linked into
 * place; `link` fails if the target exists, so concurrent writers race safely
 * and exactly one key wins.
 */
export class FileTraceKeyStore implements TraceKeyStore {
  constructor(
    private readonly rootDir: string,
    private readonly ring: KekRing,
  ) {}

  private pathFor(traceHash: string): { dir: string; path: string } {
    const hash = assertTraceHash(traceHash);
    const dir = join(this.rootDir, hash.slice(0, 2));
    return { dir, path: join(dir, `${hash}.key`) };
  }

  async put(traceHash: string, rec: Omit<KeyRecord, "depositedAt" | "traceHash">): Promise<void> {
    const { dir, path } = this.pathFor(traceHash);
    await mkdir(dir, { recursive: true, mode: 0o700 });

    const tmp = join(dir, `.${traceHash}.${randomBytes(8).toString("hex")}.tmp`);
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(wrapKey(this.ring, traceHash, rec)), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(tmp, path);
    } catch (err) {
      if (!isErrno(err, "EEXIST")) throw err;
      const existing = await this.get(traceHash);
      if (!existing || !sameKey(existing.key, rec.key)) {
        throw new KeyConflictError(`a different key is already escrowed for trace ${traceHash}`);
      }
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }

  async get(traceHash: string): Promise<KeyRecord | undefined> {
    const { path } = this.pathFor(traceHash);
    let content: string;
    try {
      content = await readFile(path, "utf8");
    } catch (err) {
      if (isErrno(err, "ENOENT")) return undefined;
      throw err;
    }
    return unwrapKey(this.ring, traceHash, JSON.parse(content) as WrappedRecord);
  }

  async exists(traceHash: string): Promise<boolean> {
    return (await this.get(traceHash)) !== undefined;
  }
}

export class MemoryTraceKeyStore implements TraceKeyStore {
  private store = new Map<string, KeyRecord>();

  async put(traceHash: string, rec: Omit<KeyRecord, "depositedAt" | "traceHash">): Promise<void> {
    assertTraceHash(traceHash);
    const existing = this.store.get(traceHash);
    if (existing) {
      if (!sameKey(existing.key, rec.key)) {
        throw new KeyConflictError(`a different key is already escrowed for trace ${traceHash}`);
      }
      return;
    }
    this.store.set(traceHash, { ...rec, traceHash, depositedAt: Date.now() });
  }

  async get(traceHash: string): Promise<KeyRecord | undefined> {
    assertTraceHash(traceHash);
    return this.store.get(traceHash);
  }

  async exists(traceHash: string): Promise<boolean> {
    return this.store.has(assertTraceHash(traceHash));
  }
}
