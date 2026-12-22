# OracleDesk x402 paid-trace server

Sells access to agent reasoning traces through x402 (verify → settle →
deliver), backed by a durable payment ledger. Architecture, payment states and
reconciliation: [`docs/architecture.md`](../docs/architecture.md#x402-payment-preparation-settlement-and-replay).

Buyer-authenticated payment status (interrupted-purchase recovery): [`docs/x402-api.md`](docs/x402-api.md).

```bash
cd oracledesk-stellar/x402
npm ci && npm run build && npm test
npm start                     # tsx server.ts; reads .env
LOG_LEVEL=debug npm start | npx pino-pretty   # readable local logs
```

## Logging and metrics (#328)

### Logs

Every line is structured pino JSON on stdout with `service`, `level`, `time`
and `msg`. Request-scoped lines carry `reqId`: an inbound `X-Request-Id`
matching `^[A-Za-z0-9-]{8,64}$` is reused, otherwise a UUID is generated, and
the id is echoed in the `X-Request-Id` response header. Payment-path lines add
`paymentId`, `traceId` and `network`. A successful purchase logs
`x402 trace delivered` with `{ stage: "delivered", verifyMs, settleMs, bytes }`.
Every failure is logged once, at `error` for 5xx kinds and `warn` otherwise,
with its `kind` and `stage`. `LOG_LEVEL` sets the level (default `info`).

**Redaction guarantees.**

- Payment payloads (signed authorisations) are never logged: only
  `paymentIdentity(...)` fields are. `PAYMENT-SIGNATURE`, `X-Payment`,
  `Authorization`, `Cookie`, `X-Api-Key`, `PAYMENT-RESPONSE` and
  `X-OracleDesk-Receipt` headers, `facilitatorApiKey`, any `paymentPayload`
  and `*.payload.signature` are censored by pino `redact`.
- The error serializer drops `config`, `request`, `response` and
  `paymentPayload` from error objects (HTTP clients, including `@x402/core`,
  embed the request body there).
- Request logs record method and path only; query strings never appear.
- pino redaction does not apply to text inside the message, so every log
  call uses a constant message and structured fields. Tests search all
  captured log output for the raw payment header, the transaction and the
  facilitator keys.

### Metrics

`/metrics` is served by a separate `node:http` listener on `METRICS_PORT`,
bound to `METRICS_HOST` (default `0.0.0.0` so a container's published port
works). It is not reachable through the public API port. Without
`METRICS_PORT` no listener starts.

| Metric | Type | Labels |
| --- | --- | --- |
| `x402_stage_total` | counter | `stage` = `prepare\|verify\|settle\|deliver`, `outcome` = `ok\|error\|timeout\|replay`, `network` |
| `x402_stage_duration_seconds` | histogram | `stage`, `network` |
| `x402_upstream_duration_seconds` | histogram | `upstream` = `facilitator_verify\|facilitator_settle\|registry\|ipfs`, `outcome` = `ok\|error\|timeout` |
| `x402_trace_cache_total` | counter | `tier` = `memory\|disk\|all`, `result` = `hit\|miss\|poisoned` |
| `x402_gateway_duration_seconds` | histogram | `gateway` (position in `IPFS_GATEWAY_URLS`, from 0), `outcome` = `ok\|http\|timeout\|too_large\|mismatch` |
| `x402_ledger_transitions_total` | counter | `from` (the allowed source states, comma-joined), `to` |
| `x402_ledger_entries` | gauge | `state` (every `PaymentState`), sampled from the ledger on scrape |
| `x402_entitlement_total` | counter | `outcome` = `ok` or any `EntitlementFailure` reason |
| `x402_errors_total` | counter | `kind` (the error codes below) |
| `process_*`, `nodejs_*` | prom-client defaults | none |

Every label comes from a closed set. `network` is one of the configured
CAIP-2 ids, or `other` for anything a client sends that is not configured.
Trace ids, payment ids, payer addresses and URLs are never labels. Replays
count as `deliver` with `outcome="replay"` and never increment `settle`. A
facilitator timeout (`X402_FACILITATOR_TIMEOUT_MS`) is still observed, with
`outcome="timeout"`. `x402_ledger_entries` runs one indexed
`SELECT state, COUNT(*) … GROUP BY state` per scrape, never per request.

The two replicas in the root `docker-compose.yml` expose separate registries
(9090 and 9091); Prometheus aggregates them by `instance`:

```yaml
scrape_configs:
  - job_name: oracledesk-x402
    scrape_interval: 15s
    static_configs:
      - targets: ["x402-1:9090", "x402-2:9091"]
```

Example: settle error rate per network,
`sum by (network) (rate(x402_stage_total{stage="settle",outcome!="ok"}[5m]))`.

### Error codes

Every failure response is `{ "error": <kind>, "message": <constant text> }`
(plus `paymentId`, `retryAfter` or `transaction` where relevant). Messages
never echo the underlying cause. The SDK's own 402 challenge and its
verification/settlement rejections keep the x402 protocol body.

| `error` | Status | Meaning |
| --- | --- | --- |
| `invalid_envelope` | 402 | `PAYMENT-SIGNATURE` is not a decodable payment payload |
| `payment_expired` | 402 | Payment time or ledger bounds expired, or no ledger anchor |
| `unsupported_requirements` | 402 | Requirements do not match what this server advertises |
| `verify_rejected` | 402 | Facilitator rejected verification (SDK body) |
| `verify_unavailable` | 503 | Facilitator unreachable or timed out during verify |
| `settle_failed` | 402 / 409 | Settlement refused; 409 while it is being reconciled |
| `settle_indeterminate` | 502 | Settlement outcome unknown; never retried automatically |
| `registry_unavailable` | 503 | Registry RPC outage (`Retry-After: 30`); not a 404 |
| `registry_restore_required` | 503 | Registry entry archived; restore needed (#329) |
| `trace_not_found` | 404 | The registry has no such trace |
| `gateway_unavailable` | 502 | No IPFS gateway served the trace, its locator is unsupported, or loading timed out |
| `trace_too_large` | 502 | Every gateway's copy exceeds `X402_TRACE_MAX_BYTES` |
| `trace_hash_mismatch` | 502 | Every gateway returned bytes that do not match the on-chain hash |
| `trace_invalid_json` | 502 | Trace bytes are not JSON |
| `ledger_unavailable` | 503 | The payment ledger could not be read or written |
| `payment_conflict` | 409 | Payment in progress or bound to another purchase |
| `verdict_refused` | 410 / policy | Registry verdict refuses sale (body keeps its `verdict`) |
| `internal` | 502 | Anything unclassified |

## Trace cache and gateway failover (#350)

Trace bytes are loaded, checked against the registry `trace_hash` and cached
before any verify or settle call, so a trace that cannot be served is never
paid for.

| Variable | Default | Meaning |
| --- | --- | --- |
| `IPFS_GATEWAY_URLS` | `IPFS_GATEWAY_URL` | Comma-separated gateways, in order of preference |
| `X402_TRACE_MAX_BYTES` | `262144` | Largest trace accepted; enforced while streaming |
| `X402_GATEWAY_TIMEOUT_MS` | `4000` | Time one gateway gets to answer |
| `X402_GATEWAY_HEDGE_MS` | `300` | Wait before also asking the next gateway |
| `X402_TRACE_CACHE_BYTES` | `33554432` | Memory cache size |
| `X402_TRACE_CACHE_DIR` | unset | Enables the disk cache in this directory |
| `X402_TRACE_CACHE_DISK_BYTES` | `268435456` | Disk cache size |

Invalid numbers stop startup. `X402_TRACE_LOAD_TIMEOUT_MS` still bounds the
whole load.

**Gateways.** The next gateway starts as soon as the previous one fails, or
after the hedge delay. The first response with the right hash wins and the
others are aborted. Three failures in a row open a gateway's breaker for 30
seconds, and wrong bytes count as two. If every breaker is open, all gateways
are tried anyway. Redirects must keep the scheme, at most three.

Locators must be a CID, `/ipfs/<cid>` or `ipfs://<cid>`. Anything else,
including `local://`, is refused without a request.

**Cache.** Entries are keyed by `trace_hash` and hold only bytes with that
SHA-256. Disk entries are checked again on every read; a bad one is deleted
and counted as `poisoned`. One entry may use at most a quarter of a tier.
Concurrent requests for a trace share one fetch, and a failed load is
remembered for 5 seconds.

**Several replicas.** Each replica has its own memory and disk cache, with no
coordination: a content-addressed entry cannot be stale. Replicas may share
one `X402_TRACE_CACHE_DIR` volume, because writes are atomic renames and reads
are verified. Each replica then applies the size limit to the entries it has
seen, so leave room on the volume. Trace bytes are not cached in Redis.

## Signed delivery receipts (#330)

Format, issuance and rotation are specified in
[`docs/architecture.md`](../docs/architecture.md#x402-signed-delivery-receipts-330).
Operationally:

```bash
# Generate a key pair (raw Ed25519, hex):
node -e 'const c=require("crypto");const k=c.generateKeyPairSync("ed25519");
const j=k.privateKey.export({format:"jwk"});
console.log(JSON.stringify([{publicKey:Buffer.from(j.x,"base64url").toString("hex"),
secret:Buffer.from(j.d,"base64url").toString("hex"),notBefore:Math.floor(Date.now()/1000)}]))'
```

Put the output in `X402_RECEIPT_KEYS` (or a file named by
`X402_RECEIPT_KEYS_FILE`; an entry may use `secretFile` instead of `secret`).
`X402_RECEIPTS=required` makes a missing key set a startup error.

| Endpoint / header | Purpose |
| --- | --- |
| `X-OracleDesk-Receipt` + body `receipt` | On delivery and every replay; identical bytes |
| `GET /receipts/:paymentId` | Re-fetch with the original `PAYMENT-SIGNATURE`; same 404 for unknown and mismatched |
| `GET /.well-known/oracledesk-x402-keys.json` | Published keys and validity windows |
| `GET /admin/payments/:id` | Admin view now includes `receipt`, `settledAt` and decoded `receiptFields` |

Buyers verify offline with `verifyReceipt(receipt, await fetchKeySet(origin))`
from `verify-client.ts` (browser-safe). Golden vectors:
`docs/vectors/x402-receipt-v1.json`, regenerated with `npx tsx receipt-vectors.ts`.

## Local paid flow (#481)

`stellar:local` exists only for the hermetic quickstart E2E
(`scripts/e2e-local.sh`). It is refused when `NODE_ENV=production`.

| Variable | Meaning |
| --- | --- |
| `X402_LOCAL_NETWORK=1` | Enables the `stellar:local` payment network |
| `LOCAL_SERVER_STELLAR_ADDRESS` | `payTo` address that receives trace payments |
| `LOCAL_FACILITATOR_URL` | Facilitator base URL (see `test/local-facilitator.ts`) |
| `X402_PRICE_ASSET` | SAC contract id the price is denominated in; the requirement then carries `{ amount, asset }` in stroops instead of a decimal `price` |
| `STELLAR_LOCAL_RPC_URL` | Soroban RPC used to build the local facilitator |

`test/local-facilitator.ts` is a real facilitator for this network: `/verify`
decodes the signed SAC `transfer` and simulates it, `/settle` wraps the
buyer's transaction in a fee-bump paid by `LOCAL_FACILITATOR_SECRET` and
returns the sealed hash. The buyer side is `scripts/e2e/x402-buy.ts`.

## Entitlement tokens (#535)

Daily-pass holders receive a short-lived EdDSA JWS from the Backend
(`POST /traces/:id/unlock`) and present it in `X-OracleDesk-Entitlement`
instead of paying again. The x402 route verifies the token against a JWKS
published by the Backend and serves the trace through the same verified-load
and verdict path as a paid delivery — no payment ledger or facilitator call.

**Flow:**

1. The token is split into three base64url parts; anything else is `malformed`.
2. The header `alg` is checked first. Only `EdDSA` is accepted; `HS256`, `none`
   and anything else return `alg_not_allowed` before any key lookup.
3. The `kid` is resolved from the JWKS cache (`X402_ENTITLEMENT_JWKS_URL`). On
   a cache miss the JWKS is re-fetched at most once per 30 s. A failed or
   malformed fetch never poisons the cache.
4. The signature is verified with `node:crypto` `verify(null, ...)`.
5. `exp` / `nbf` with `X402_ENTITLEMENT_CLOCK_SKEW_SECS` (default 30 s), then
   `iss`, `aud`, and `onChainTraceId` are checked. A `null` `onChainTraceId`
   gives `no_onchain_trace`; a different value gives `wrong_trace`.
6. Revocation is read from `entitlement:revoked:<jti>` in the shared store. Any
   store error refuses the request (`revocation_unavailable`).
7. Per-`jti` uses are counted with `X402_ENTITLEMENT_MAX_USES` (default 5).

A refused entitlement returns `401` (or `503` for `revocation_unavailable` /
`jwks_unavailable` with `Retry-After: 5`) and **never** falls back to a 402
charge. If both `X-OracleDesk-Entitlement` and a payment header are present,
the payment path runs and the entitlement is ignored.

Entitled responses carry `X-OracleDesk-Access: entitlement` and no
`PAYMENT-RESPONSE` or receipt.

**Production requirement:** `X402_STORE=redis` is required when entitlements
are enabled (`X402_ENTITLEMENT_JWKS_URL` is set) in `NODE_ENV=production`,
because the memory store cannot see Backend revocations.

| Variable | Default | Meaning |
| --- | --- | --- |
| `X402_ENTITLEMENT_JWKS_URL` | unset (disabled) | JWKS endpoint, must be `https:` in prod |
| `X402_ENTITLEMENT_AUDIENCE` | `oracledesk-x402` | Required `aud` claim |
| `X402_ENTITLEMENT_ISSUER` | `oracledesk-backend` | Required `iss` claim |
| `X402_ENTITLEMENT_JWKS_TTL_SECS` | `300` | Cache TTL for JWKS response |
| `X402_ENTITLEMENT_MAX_USES` | `5` | Max deliveries per `jti` |
| `X402_ENTITLEMENT_CLOCK_SKEW_SECS` | `30` | Clock tolerance for `exp`/`nbf` |

**Error reasons** (returned as `reason` in the JSON error body):

`malformed`, `alg_not_allowed`, `unknown_kid`, `bad_signature`, `expired`,
`not_yet_valid`, `wrong_issuer`, `wrong_audience`, `wrong_trace`,
`no_onchain_trace`, `revoked`, `revocation_unavailable`, `uses_exhausted`,
`jwks_unavailable`.

## Multiple instances (#343)

`X402_STORE` selects the payment ledger: `sqlite` (default, single instance),
`memory` (tests), or `redis` for several replicas behind a load balancer.
`X402_LEDGER` is a deprecated alias.

With `X402_STORE=redis` (`REDIS_URL` required, `ioredis` is an optional
dependency loaded only then):

- **One source of truth.** `RedisPaymentLedger` (`redis-payment-ledger.ts`)
  keeps each payment in the hash `x402:pay:{id}`. There is no second payment
  keyspace; `PaymentLeases` (`payment-leases.ts`, which replaces
  `payment-coordinator.ts` and fixes its empty-token renew/release) only
  decides who may move a payment.
- **Fencing.** A request acquires `lock:pay:{id}` before claiming (another
  replica holding it gets `409 payment_in_progress` with `Retry-After`).
  Every ledger transition carries the lease's fence, and a Lua script checks
  the from-state and fence atomically. A lower fence is a stale owner and
  fails with `LedgerConflict`; a higher fence may take over only a
  `verifying` row, or move a row to `indeterminate`, never back into
  `settling`. The lease is re-checked right before `verifying → settling`;
  after that nothing aborts the settle. The memory and SQLite ledgers apply
  the same rule (SQLite schema v3 adds `fence`, `owner`, `settle_started_at`).
- **Reconcile.** The periodic `reconcileStuck` only moves `verifying`/`settling`
  rows older than the settlement bound **and** whose lease no longer exists.
- **`indeterminate`** means a settle may or may not have reached the chain
  (crash or lease loss mid-settle). The payment is never settled again
  automatically; the settlement reconciler or an operator decides from chain
  state. A client retry gets the conflict answer, not a second settle.

Redis requirements: a single primary with `appendonly yes` (`appendfsync
everysec`). Startup fails if AOF is off unless `X402_ALLOW_VOLATILE_REDIS=1`.
Even with AOF a failover can lose about a second of writes. Fence counters
(`fence:pay:{id}`) never expire, so they stay monotonic for as long as the
ledger row exists. Terminal rows expire after `X402_LEDGER_RETENTION_DAYS`
(30). Each payment record (verified response body plus trace bytes) is
capped by `X402_REDIS_MAX_BODY_BYTES` (4 MiB): size Redis memory as roughly
that times the payments kept. Other settings: `X402_LOCK_TTL_MS` (30000,
renewed every third), `X402_INSTANCE_ID` (default: hostname).

Topology: `docker compose up --build` at the repo root runs `x402-1` and
`x402-2` (`Dockerfile.x402`, build context `oracledesk-stellar/`) against an
AOF-enabled Redis. Tests: `REDIS_URL=redis://localhost:6379/15 npm test` runs
the Redis ledger, lease and two-replica tests in `fencing.test.ts` (skipped
without `REDIS_URL`; CI runs them with a Redis service).
