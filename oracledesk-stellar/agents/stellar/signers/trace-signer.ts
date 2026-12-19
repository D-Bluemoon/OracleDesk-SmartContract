/**
 * Message signers for trace attestations (#349).
 *
 * The transaction signers in this directory refuse arbitrary payloads on
 * purpose. A trace signer is the one exception, so it is narrowed the other
 * way: it signs *only* a well-formed `oracledesk-trace-v1` attestation
 * (core/signing.ts `buildTraceAttestationMessage`). Anything else, such as a
 * transaction hash, an auth-entry preimage or a key-binding message, is
 * refused before it reaches a key, so a compromised caller cannot turn the
 * trace key into a general-purpose signing oracle.
 */
import { Keypair, StrKey, xdr } from "@stellar/stellar-sdk";

export const TRACE_ATTESTATION_DOMAIN = "oracledesk-trace-v1";

export interface TraceSigner {
  /** Raw 32-byte Ed25519 public key; must be bound via `add_signing_key`. */
  readonly publicKey: Uint8Array;
  signAttestation(msg: Uint8Array): Promise<Uint8Array>;
}

export class TraceMessageRejected extends Error {
  constructor(reason: string) {
    super(`trace signer refused message: ${reason}`);
    this.name = "TraceMessageRejected";
  }
}

const DOMAIN = Buffer.from(TRACE_ATTESTATION_DOMAIN, "ascii");
const NETWORK_ID_LEN = 32;
const MARKET_ID_LEN = 8;
const TRACE_HASH_LEN = 32;
/** XDR(ScVal::Address): contract = 40 bytes, account = 44 bytes. */
const ADDRESS_LENS = [40, 44] as const;

function readAddress(msg: Buffer, off: number, want: "contract" | "any"): number {
  for (const len of ADDRESS_LENS) {
    if (off + len > msg.length) continue;
    try {
      const v = xdr.ScVal.fromXDR(msg.subarray(off, off + len));
      if (v.switch() !== xdr.ScValType.scvAddress()) continue;
      const kind = v.address().switch();
      if (want === "contract" && kind !== xdr.ScAddressType.scAddressTypeContract()) continue;
      return off + len;
    } catch {
      // not an address of this length
    }
  }
  throw new TraceMessageRejected(`no ${want} address at byte ${off}`);
}

/**
 * Checks `msg` has exactly the attestation layout: domain tag, network id,
 * registry contract address, agent address, market id, action tag (with the
 * symbol for `Other`), trace hash, and nothing after it.
 */
export function assertTraceAttestationMessage(msg: Uint8Array): void {
  const buf = Buffer.from(msg);
  if (buf.length < DOMAIN.length || !buf.subarray(0, DOMAIN.length).equals(DOMAIN)) {
    throw new TraceMessageRejected(`missing ${TRACE_ATTESTATION_DOMAIN} domain tag`);
  }
  let off = DOMAIN.length + NETWORK_ID_LEN;
  off = readAddress(buf, off, "contract");
  off = readAddress(buf, off, "any");
  off += MARKET_ID_LEN;
  if (off >= buf.length) throw new TraceMessageRejected("truncated before action tag");
  const tag = buf[off]!;
  off += 1;
  if (tag > 8) throw new TraceMessageRejected(`unknown action tag ${tag}`);
  if (tag === 8) {
    // XDR(ScVal::Symbol): 4-byte type, 4-byte length, padded to 4.
    if (off + 8 > buf.length) throw new TraceMessageRejected("truncated Other symbol");
    const len = buf.readUInt32BE(off + 4);
    const symLen = 8 + Math.ceil(len / 4) * 4;
    try {
      const v = xdr.ScVal.fromXDR(buf.subarray(off, off + symLen));
      if (v.switch() !== xdr.ScValType.scvSymbol()) throw new Error("not a symbol");
    } catch {
      throw new TraceMessageRejected("malformed Other symbol");
    }
    off += symLen;
  }
  if (buf.length !== off + TRACE_HASH_LEN) {
    throw new TraceMessageRejected(`length ${buf.length} does not match the attestation layout (${off + TRACE_HASH_LEN})`);
  }
}

/** Signs with a dedicated `TRACE_SIGNING_SECRET`, never the transaction key. */
export function localTraceSigner(secret: string): TraceSigner {
  const kp = Keypair.fromSecret(secret);
  return {
    publicKey: new Uint8Array(kp.rawPublicKey()),
    async signAttestation(msg) {
      assertTraceAttestationMessage(msg);
      return new Uint8Array(kp.sign(Buffer.from(msg)));
    },
  };
}

export type TraceSignerTransport = (url: string, body: { message: string }) => Promise<{ signature: string }>;

const httpTransport: TraceSignerTransport = async (url, body) => {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`trace signer ${res.status}`);
  return (await res.json()) as { signature: string };
};

/**
 * POSTs `{ message: <hex> }` to a remote signer and expects `{ signature:
 * <hex> }`. The returned signature is verified locally against `publicKey`
 * before use, so a misbehaving signer cannot slip a bad signature on-chain,
 * where ed25519_verify would trap.
 */
export function remoteTraceSigner(opts: { url: string; publicKey: string | Uint8Array; transport?: TraceSignerTransport }): TraceSigner {
  const publicKey = typeof opts.publicKey === "string"
    ? new Uint8Array(opts.publicKey.startsWith("G") ? StrKey.decodeEd25519PublicKey(opts.publicKey) : Buffer.from(opts.publicKey, "hex"))
    : opts.publicKey;
  if (publicKey.length !== 32) throw new Error("TRACE_SIGNER_PUBKEY must be a 32-byte Ed25519 key (G... or hex)");
  const verifier = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(publicKey)));
  const transport = opts.transport ?? httpTransport;
  return {
    publicKey,
    async signAttestation(msg) {
      assertTraceAttestationMessage(msg);
      const { signature } = await transport(opts.url, { message: Buffer.from(msg).toString("hex") });
      const sig = Buffer.from(signature ?? "", "hex");
      if (sig.length !== 64 || !verifier.verify(Buffer.from(msg), sig)) {
        throw new Error("remote trace signer returned an invalid signature");
      }
      return new Uint8Array(sig);
    },
  };
}
