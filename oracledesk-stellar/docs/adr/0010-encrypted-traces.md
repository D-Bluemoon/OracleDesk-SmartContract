# ADR 0010: Encrypted trace envelopes

## Status

Proposed (#358). This ADR fixes the envelope format and the escrow primitives.
Agent-side encryption, the key-deposit API and the x402 load path follow in
later changes.

## Context

Trace records in the reasoning registry are public, and agents pin plaintext
trace bytes to IPFS, so anyone can fetch a trace for free and bypass the x402
paywall. `x402/trace-crypto.ts` and `x402/key-store.ts` were added for this
(#83) but never used, and both had defects: the AES-GCM additional data was
computed but never passed to the cipher, and the key store built file paths
from unvalidated input and was not write-once under concurrency.

## Decision

### Hashes and CIDs

- `trace_hash` on chain stays `sha256(plaintext canonical JSON)`, exactly as
  today. Signed traces, chained traces (`prev_trace_hash`) and Merkle batch
  leaves all commit to the plaintext, so none of them change meaning.
- `ipfs_cid` becomes the raw CIDv1 (sha2-256) of the **envelope** bytes. Its
  multihash is `sha256(envelope)`, so the ciphertext can be checked against the
  CID without trusting a gateway. The plaintext is checked against
  `trace_hash` after decryption.
- The registry stores the CID as an opaque string, so **no contract change is
  needed**.

### Envelope `oracledesk-trace-enc-v1`

Canonical JSON (keys sorted, no whitespace):

```json
{"alg":"A256GCM","ct":"<base64>","iv":"<base64>","kid":"<key id>","traceHash":"<64 hex>","v":1}
```

- `alg`: AES-256-GCM with a fresh random 32-byte data key per trace.
- `iv`: exactly 12 random bytes. Any other length is rejected.
- `ct`: `base64(ciphertext ‖ 16-byte tag)`. The decoded size is capped at
  `MAX_TRACE_BYTES` (1 MiB).
- AAD: the UTF-8 bytes of `"oracledesk-trace-enc-v1" ‖ traceHash ‖ kid`.
  `traceHash` is fixed-length hex, so the concatenation is unambiguous.
  Swapping `traceHash` or `kid` in a stored envelope fails authentication.
- Decryption takes the on-chain `trace_hash` as a separate argument and
  requires both that it equals the envelope's `traceHash` and that
  `sha256(plaintext)` equals it.

Readers tell the two formats apart by content: an envelope has `v`, `alg` and
`ct`, while a plaintext trace has `schemaVersion` or the V1 trace fields.
Traces published before this change stay plaintext and keep working.

Vectors: `docs/vectors/trace-envelope-v1.json`, checked by
`x402/trace-crypto.test.ts` against both the module and WebCrypto.

### Key escrow

- Records are keyed by `traceHash`, which must match `^[0-9a-f]{64}$`.
- Data keys are wrapped with AES-256-GCM under a key-encryption key (KEK), with
  the trace hash as AAD. KEKs form a ring (`X402_KEKS="kid:base64,..."`,
  `X402_KEK_ACTIVE`): new records use the active KEK, and reads select the KEK
  named in the record's `kek_id`, so KEKs can be rotated.
- The file store writes a `0600` temp file, fsyncs it and hard-links it into
  place (`link` never replaces), with `0700` shard directories. Concurrent
  deposits for one hash produce exactly one winner; a different key for an
  existing hash is a conflict.
- Losing every KEK loses every escrowed key. Keep an offline KEK backup; the
  agent-side escrow (to follow) is the recovery path.

## Consequences

- Buyers can still re-share a trace they paid for (no DRM).
- A shared Redis store, the deposit API and agent/x402 integration build on
  these primitives without changing the format.
