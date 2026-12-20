import "dotenv/config";
import { pathToFileURL } from "node:url";
import { rpc } from "@stellar/stellar-sdk";
import { hostname } from "node:os";
import { MemoryPaymentLedger, SqlitePaymentLedger, type PaymentLedger } from "./payment-ledger.js";
import { PaymentLeases } from "./payment-leases.js";
import { RedisPaymentLedger } from "./redis-payment-ledger.js";
import { createStore, type SharedStore } from "./store.js";
import { DiskStore, MemoryLruStore, VerifiedTraceCache } from "./trace-cache.js";
import {
  createTraceApi,
  DEFAULT_TRACE_CACHE_BYTES,
  MapTraceRepository,
  type TraceListRepository,
  type TraceRecord,
  type TraceApiOptions,
  type TraceRepository,
} from "./trace-api.js";
import { createRegistryTraceRepository, type RegistryTraceRepository } from "./registry-trace-repository.js";
import { logger } from "./logger.js";
import { EntitlementVerifier } from "./entitlement.js";
import { createMetrics, startMetricsServer, type X402Metrics } from "./metrics.js";
import { receiptSignerFromEnv } from "./receipt-keys.js";
import {
  RefundExecutor,
  refundPolicyFromEnv,
  sweepRefunds,
} from "./refunds.js";
import { statusChallengeKeyFromEnv } from "./payment-status.js";

/** Soroban RPC for a payment network; always chosen from the entry's network. */
function rpcUrlFor(network: string): string {
  if (network === "stellar:local") {
    // #481: hermetic quickstart E2E only; never a real network.
    return process.env.STELLAR_LOCAL_RPC_URL ?? "http://localhost:8000/soroban/rpc";
  }
  return network === "stellar:testnet"
    ? (process.env.STELLAR_TESTNET_RPC_URL ??
        "https://soroban-testnet.stellar.org")
    : (process.env.STELLAR_MAINNET_RPC_URL ?? "https://soroban.stellar.org");
}

interface BuiltRepository {
  repository: TraceRepository;
  listRepository?: TraceListRepository;
  registryRepository?: RegistryTraceRepository;
}

export async function buildRepository(
  env = process.env,
  createRegistry = createRegistryTraceRepository,
): Promise<BuiltRepository> {
  const contractId = env.REASONING_REGISTRY_CONTRACT_ID;
  if (contractId) {
    logger.info(
      { event: "x402_repository", source: "reasoning-registry", contractId, listing: true },
      "reading traces from reasoning-registry",
    );
    const repository = await createRegistry({
      contractId,
      rpcUrl:
        env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org",
      networkPassphrase:
        env.STELLAR_NETWORK_PASSPHRASE ??
        "Test SDF Network ; September 2015",
    });
    return { repository, listRepository: repository, registryRepository: repository };
  }
  logger.warn(
    { event: "x402_repository", source: "TRACE_RECORDS_JSON", listing: false },
    "REASONING_REGISTRY_CONTRACT_ID not set; falling back to TRACE_RECORDS_JSON",
  );
  const records = JSON.parse(
    env.TRACE_RECORDS_JSON ?? "[]",
  ) as TraceRecord[];
  return {
    repository: new MapTraceRepository(
      new Map(records.map((record) => [record.traceId, record])),
    ),
  };
}

export function instanceId(env: NodeJS.ProcessEnv): string {
  return env.X402_INSTANCE_ID || hostname();
}

/**
 * #343: `X402_STORE=memory|sqlite|redis` selects the payment ledger.
 * `redis` also builds the shared lease store; the ledger is then the only
 * payment state and every transition is fenced. `X402_LEDGER` is the
 * deprecated alias.
 */
export async function buildLedger(env: NodeJS.ProcessEnv): Promise<{
  ledger: PaymentLedger;
  leases?: PaymentLeases;
  store?: SharedStore;
}> {
  if (env.X402_LEDGER && !env.X402_STORE)
    logger.warn({ event: "x402_deprecated_env" }, "X402_LEDGER is deprecated; use X402_STORE");
  const mode = env.X402_STORE ?? env.X402_LEDGER ?? "sqlite";
  if (mode === "memory") return { ledger: new MemoryPaymentLedger() };
  if (mode === "sqlite")
    return { ledger: new SqlitePaymentLedger(env.X402_LEDGER_PATH ?? "./.x402-ledger.sqlite") };
  if (mode !== "redis") throw new Error("X402_STORE must be memory, sqlite or redis");
  if (!env.REDIS_URL) throw new Error("X402_STORE=redis requires REDIS_URL");
  const ledger = await RedisPaymentLedger.connect(env.REDIS_URL, {
    retentionDays: Number(env.X402_LEDGER_RETENTION_DAYS ?? 30),
    ...(env.X402_REDIS_MAX_BODY_BYTES ? { maxBodyBytes: Number(env.X402_REDIS_MAX_BODY_BYTES) } : {}),
  });
  try {
    await ledger.assertDurable(env.X402_ALLOW_VOLATILE_REDIS === "1");
    const store = await createStore("redis", env.REDIS_URL);
    const leases = new PaymentLeases(store, {
      ttlMs: Number(env.X402_LOCK_TTL_MS ?? 30_000),
      onLost: (l) => logger.warn({ event: "x402_lease_lost", paymentId: l.paymentId }, "payment lease lost"),
    });
    return { ledger, leases, store };
  } catch (error) {
    ledger.close();
    throw error;
  }
}

/** Gateway failover and trace cache settings (#350). */
export function traceOptionsFromEnv(
  env: NodeJS.ProcessEnv,
  metrics: X402Metrics,
): Pick<
  TraceApiOptions,
  "gateways" | "ipfsGateway" | "cache" | "traceMaxBytes" | "gatewayTimeoutMs" | "gatewayHedgeMs"
> {
  const number = (name: string) => (env[name] ? Number(env[name]) : undefined);
  const gateways = (env.IPFS_GATEWAY_URLS ?? "").split(",").map((g) => g.trim()).filter(Boolean);
  return {
    ipfsGateway: env.IPFS_GATEWAY_URL || "https://ipfs.io/ipfs",
    gateways: gateways.length ? gateways : undefined,
    traceMaxBytes: number("X402_TRACE_MAX_BYTES"),
    gatewayTimeoutMs: number("X402_GATEWAY_TIMEOUT_MS"),
    gatewayHedgeMs: number("X402_GATEWAY_HEDGE_MS"),
    cache: new VerifiedTraceCache(
      [
        new MemoryLruStore(number("X402_TRACE_CACHE_BYTES") ?? DEFAULT_TRACE_CACHE_BYTES),
        ...(env.X402_TRACE_CACHE_DIR
          ? [
              new DiskStore(
                env.X402_TRACE_CACHE_DIR,
                number("X402_TRACE_CACHE_DISK_BYTES") ?? 256 * 1024 * 1024,
              ),
            ]
          : []),
      ],
      metrics.trace,
    ),
  };
}

async function main() {
  // #481: the local network exists only for the hermetic E2E; refuse it in
  // production so a misconfigured env can never expose a fake payTo.
  if (process.env.X402_LOCAL_NETWORK === "1" && process.env.NODE_ENV === "production") {
    throw new Error("X402_LOCAL_NETWORK=1 is refused when NODE_ENV=production");
  }
  const { ledger, leases, store } = await buildLedger(process.env);
  // Refunds (#279): settled-but-undelivered payments past the redelivery
  // window are refunded from a dedicated account. Fail fast on a missing key.
  const refundPolicy = refundPolicyFromEnv(process.env);
  const refundsEnabled = process.env.X402_REFUNDS_ENABLED === "1";
  if (refundsEnabled && !process.env.X402_REFUND_SECRET) {
    ledger.close();
    throw new Error("X402_REFUNDS_ENABLED=1 requires X402_REFUND_SECRET");
  }
  const refundExecutor = refundsEnabled
    ? new RefundExecutor({
        ledger,
        policy: refundPolicy,
        secret: process.env.X402_REFUND_SECRET!,
        rpcFor: (network) => new rpc.Server(rpcUrlFor(network), { timeout: 10 }),
      })
    : undefined;
  // #300: no longer clobber in-flight payments at startup. Reconciliation
  // is age-based and only touches entries older than the settlement bound.
  const reconcileMs = Number(process.env.X402_RECONCILE_MS ?? 30_000);
  const reconcileBatch = Number(process.env.X402_RECONCILE_BATCH ?? 50);
  const settleBound = Number(
    (process.env.X402_MAX_TIMEOUT_SECONDS ?? 60) as number,
  ) * 1000 + Number(process.env.X402_FACILITATOR_TIMEOUT_MS ?? 5000);
  let reconcileTimer: ReturnType<typeof setInterval> | undefined;
  // Select settling entries older than the bound and mark them indeterminate
  // (the reconciler then decides their fate from chain state). Live requests
  // owned by another replica are never touched.
  const reconcile = () =>
    ledger.reconcileStuck(settleBound, leases ? (id) => leases.held(id) : undefined).then((n) => {
      if (n > 0)
        logger.warn(
          { event: "x402_reconciled", count: n },
          "reconciled stuck payments",
        );
    }).catch((err) =>
      logger.error({ event: "x402_reconcile_failed", err }, "reconciliation error"),
    );
  reconcileTimer = setInterval(reconcile, reconcileMs);
  // #330: fails startup when receipts are configured (or required) but the
  // key set is missing or invalid; payments are never settled unreceipted.
  let receiptSigner;
  try {
    receiptSigner = await receiptSignerFromEnv();
  } catch (error) {
    if (reconcileTimer) clearInterval(reconcileTimer);
    ledger.close();
    throw error;
  }
  const built = await buildRepository();
  // #481: stellar:local, enabled only by X402_LOCAL_NETWORK=1, for the
  // hermetic quickstart E2E. X402_PRICE_ASSET is the local SAC contract id.
  const localNet =
    process.env.X402_LOCAL_NETWORK === "1" &&
    process.env.LOCAL_SERVER_STELLAR_ADDRESS &&
    process.env.LOCAL_FACILITATOR_URL
      ? [
          {
            network: "stellar:local" as const,
            payTo: process.env.LOCAL_SERVER_STELLAR_ADDRESS,
            facilitatorUrl: process.env.LOCAL_FACILITATOR_URL,
          },
        ]
      : [];
  const networks = [
    ...localNet,
    ...(process.env.TESTNET_SERVER_STELLAR_ADDRESS &&
    process.env.TESTNET_FACILITATOR_URL
      ? [
          {
            network: "stellar:testnet" as const,
            payTo: process.env.TESTNET_SERVER_STELLAR_ADDRESS,
            facilitatorUrl: process.env.TESTNET_FACILITATOR_URL,
            facilitatorApiKey: process.env.TESTNET_FACILITATOR_API_KEY,
          },
        ]
      : []),
    ...(process.env.MAINNET_SERVER_STELLAR_ADDRESS &&
    process.env.MAINNET_FACILITATOR_URL
      ? [
          {
            network: "stellar:pubnet" as const,
            payTo: process.env.MAINNET_SERVER_STELLAR_ADDRESS,
            facilitatorUrl: process.env.MAINNET_FACILITATOR_URL,
            facilitatorApiKey: process.env.MAINNET_FACILITATOR_API_KEY,
          },
        ]
      : []),
  ];
  const metrics = createMetrics({
    networks: networks.map((n) => n.network),
    countByState: () => ledger.countByState(),
    defaultMetrics: true,
  });
  const paymentsDisabled = process.env.PAYMENTS_DISABLED === "1";

  // ── #535: entitlement verifier ────────────────────────────────────────────
  const entJwksUrl = process.env.X402_ENTITLEMENT_JWKS_URL;
  if (entJwksUrl && !/^https:\/\//.test(entJwksUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)/.test(entJwksUrl)) {
    throw new Error("X402_ENTITLEMENT_JWKS_URL must use https: (or loopback http: for tests)");
  }
  const entitlementStore = await createStore(process.env.X402_STORE);
  if (
    entJwksUrl &&
    (process.env.X402_STORE ?? "memory") === "memory" &&
    process.env.NODE_ENV === "production"
  ) {
    throw new Error(
      "Entitlements (X402_ENTITLEMENT_JWKS_URL) require X402_STORE=redis in production " +
        "(see #343 — MemoryStore cannot see Backend revocations across replicas)"
    );
  }
  const entitlement = entJwksUrl
    ? new EntitlementVerifier({
        jwksUrl: entJwksUrl,
        audience: process.env.X402_ENTITLEMENT_AUDIENCE ?? "oracledesk-x402",
        issuer: "oracledesk-backend",
        jwksTtlMs: Number(process.env.X402_ENTITLEMENT_JWKS_TTL_SECS ?? 300) * 1000,
        clockSkewSecs: Number(process.env.X402_ENTITLEMENT_CLOCK_SKEW_SECS ?? 30),
        maxUses: Number(process.env.X402_ENTITLEMENT_MAX_USES ?? 5),
        store: entitlementStore,
      })
    : undefined;
  // ── end #535 ──────────────────────────────────────────────────────────────

  const app = createTraceApi({
    logger,
    metrics,
    receiptSigner,
    ledger,
    leases,
    instanceId: instanceId(process.env),
    redeliveryWindowSecs: refundPolicy.redeliveryWindowMs / 1000,
    ledgerSequence: async (network) => {
      return (
        await new rpc.Server(rpcUrlFor(network), { timeout: 5 }).getLatestLedger()
      ).sequence;
    },
    adminToken: process.env.X402_ADMIN_TOKEN,
    statusChallengeKey: statusChallengeKeyFromEnv(process.env, (msg) => logger.warn(msg)),
    refundPolicy,
    refundSweepMs: Number(process.env.X402_REFUND_SWEEP_MS ?? 60_000),
    ...(process.env.X402_STATUS_RATE_PER_MIN
      ? { statusRatePerMin: Number(process.env.X402_STATUS_RATE_PER_MIN) }
      : {}),
    requireAllNetworks: process.env.X402_REQUIRE_ALL_NETWORKS !== "false",
    traceLoadTimeoutMs: Number(process.env.X402_TRACE_LOAD_TIMEOUT_MS ?? 10000),
    maxTimeoutSeconds: Number(process.env.X402_MAX_TIMEOUT_SECONDS ?? 60),
    facilitatorTimeoutMs: Number(
      process.env.X402_FACILITATOR_TIMEOUT_MS ?? 5000,
    ),
    ...built,
    paymentsDisabled,
    ...traceOptionsFromEnv(process.env, metrics),
    price: process.env.TRACE_PRICE_USDC ?? "0.01",
    ...(process.env.X402_PRICE_ASSET ? { priceAsset: process.env.X402_PRICE_ASSET } : {}),
    networks,
    ...(entitlement ? { entitlement } : {}),
  });

  try {
    await app.locals.ready;
  } catch (error) {
    ledger.close();
    throw error;
  }
  logger.info(
    {
      event: "x402_networks",
      networks: app.locals.networks,
      receipts: receiptSigner ? receiptSigner.kid : null,
    },
    "x402 networks ready",
  );
  const port = Number(process.env.PORT ?? 3001);
  const onListen = () => {
    logger.info({ event: "x402_listening", port }, "x402 trace API listening");
  };
  const server = paymentsDisabled
    ? app.listen(port, "127.0.0.1", onListen)
    : app.listen(port, onListen);
  let sweeping = false;
  const sweeper = refundExecutor
    ? setInterval(() => {
        if (sweeping) return;
        sweeping = true;
        sweepRefunds(ledger, refundExecutor, refundPolicy, {
          batch: Number(process.env.X402_REFUND_BATCH ?? 10),
        })
          .catch((error) =>
            console.error(JSON.stringify({ event: "x402_refund_sweep_failed", error: String(error) })),
          )
          .finally(() => {
            sweeping = false;
          });
      }, Number(process.env.X402_REFUND_SWEEP_MS ?? 60_000))
    : undefined;
  // Separate listener: /metrics is never exposed on the public API port.
  const metricsPort = process.env.METRICS_PORT
    ? Number(process.env.METRICS_PORT)
    : undefined;
  const metricsServer =
    metricsPort !== undefined ? startMetricsServer(metricsPort, metrics) : undefined;
  if (metricsServer)
    logger.info({ event: "x402_metrics_listening", port: metricsPort }, "metrics listening");
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      // Stop the sweeper before the ledger it writes to is closed.
      if (sweeper) clearInterval(sweeper);
      if (reconcileTimer) clearInterval(reconcileTimer);
      metricsServer?.close();
      server.close(() => {
        leases?.close();
        ledger.close();
        void store?.close();
      });
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    logger.fatal({ err }, "x402 startup failed");
    process.exit(1);
  });
}
