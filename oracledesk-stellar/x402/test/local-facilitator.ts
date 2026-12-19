/**
 * #481: a *real* facilitator for the `stellar:local` quickstart network, used
 * only by scripts/e2e-local.sh. Unlike test/fake-facilitator.ts it does not
 * trust knobs: /verify decodes the payment's signed SAC `transfer` and
 * simulates it against the local RPC, and /settle rebuilds the transaction
 * with the fee payer as source, submits it, and returns the real hash.
 *
 * Run:  npx tsx x402/test/local-facilitator.ts --port 4021
 * Env:  LOCAL_FACILITATOR_SECRET  S... secret of the fee-payer account
 *       STELLAR_LOCAL_RPC_URL     Soroban RPC (default http://localhost:8000/soroban/rpc)
 *       LOCAL_NETWORK_PASSPHRASE  default "Standalone Network ; February 2017"
 *
 * GET /calls returns the recorded verify/settle calls so the E2E can assert
 * a replay produced no second settlement.
 */
import express from "express";
import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import {
  Address,
  Keypair,
  rpc,
  scValToNative,
  FeeBumpTransaction,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

const PASSPHRASE =
  process.env.LOCAL_NETWORK_PASSPHRASE ?? "Standalone Network ; February 2017";
const NETWORK = "stellar:local";
const POLL_TIMEOUT_MS = 35_000; // quickstart ledgers close in ~5 s; allow slack

interface PaymentRequirements {
  network?: string;
  scheme?: string;
  payTo?: string;
  amount?: string;
  asset?: string;
  maxTimeoutSeconds?: number;
}

interface CallRecord {
  kind: string;
  network?: string;
  payload?: unknown;
}

/** Finds the transaction XDR inside the x402 authorization payload. */
function payloadXdr(body: any): string | undefined {
  const candidates = [
    body?.paymentPayload?.payload?.transaction,
    body?.paymentPayload?.payload?.transactionXdr,
    body?.paymentPayload?.payload?.tx,
    body?.paymentPayload?.payload,
    body?.paymentPayload,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.length > 20) return c;
  }
  return undefined;
}

interface SacTransfer {
  asset: string;
  from: string;
  to: string;
  amount: bigint;
}

/**
 * Scans a transaction for one `invokeHostFunction` op that calls
 * `transfer(from, to, amount)` on a SAC contract. Returns the first match.
 */
function findSacTransfer(
  tx: Transaction | FeeBumpTransaction,
): SacTransfer | undefined {
  const inner = tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
  for (const op of inner.operations()) {
    const body = op.body();
    if (body.switch() !== xdr.OperationType.invokeHostFunction()) continue;
    const hf = body.invokeHostFunction().func()?.switch();
    if (hf !== xdr.HostFunctionType.invokeContract()) continue;
    const call = body.invokeHostFunction().func()!.invokeContract()!;
    const fn = call.functionName()?.toString();
    if (fn !== "transfer") continue;
    const args = call.args();
    if (!args) continue;
    const vals = Array.isArray(args) ? args : [args];
    const [fromV, toV, amountV] = vals;
    try {
      const from = scValToNative(fromV!) as Address;
      const to = scValToNative(toV!) as Address;
      const amount = BigInt(scValToNative(amountV!) as bigint);
      const asset = Address.fromScAddress(call.contractAddress()).toString();
      return { asset, from: from.toString(), to: to.toString(), amount };
    } catch {
      continue;
    }
  }
  return undefined;
}

export async function localFacilitator(opts: {
  rpcUrl: string;
  passphrase?: string;
  feePayerSecret: string;
  port?: number;
}) {
  const passphrase = opts.passphrase ?? PASSPHRASE;
  const server = new rpc.Server(opts.rpcUrl, { allowHttp: opts.rpcUrl.startsWith("http://"), timeout: 15 });
  const feePayer = Keypair.fromSecret(opts.feePayerSecret);
  const calls: CallRecord[] = [];

  const verify = async (body: any): Promise<{ isValid: boolean; invalidReason?: string; payer?: string }> => {
    const req = (body?.paymentRequirements ?? {}) as PaymentRequirements;
    const xdrString = payloadXdr(body);
    if (!xdrString) return { isValid: false, invalidReason: "missing_transaction" };
    let tx: Transaction | FeeBumpTransaction;
    try {
      tx = TransactionBuilder.fromXDR(xdrString, passphrase);
    } catch {
      return { isValid: false, invalidReason: "bad_xdr" };
    }
    if (req.network && req.network !== NETWORK) {
      return { isValid: false, invalidReason: "network_mismatch" };
    }
    const transfer = findSacTransfer(tx);
    if (!transfer) return { isValid: false, invalidReason: "no_sac_transfer" };
    if (req.payTo && transfer.to !== req.payTo) {
      return { isValid: false, invalidReason: "wrong_recipient" };
    }
    if (req.asset) {
      const want = req.asset.replace(/^stellar:/, "");
      const got = transfer.asset.replace(/^stellar:/, "");
      if (want !== got && !got.endsWith(want) && !want.endsWith(got)) {
        return { isValid: false, invalidReason: "wrong_asset" };
      }
    }
    const required = req.amount !== undefined && /^\d+$/.test(String(req.amount))
      ? BigInt(String(req.amount))
      : undefined;
    if (required !== undefined && transfer.amount < required) {
      return { isValid: false, invalidReason: "insufficient_amount" };
    }
    // The payer must have signed: at least one signature on the envelope.
    const scanned = tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
    if (scanned.signatures.length === 0) {
      return { isValid: false, invalidReason: "unsigned" };
    }
    // Simulate: the transfer must actually succeed on this ledger.
    try {
      const sim = await server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) {
        return { isValid: false, invalidReason: `simulation_failed: ${sim.error}` };
      }
    } catch (err) {
      return { isValid: false, invalidReason: `simulation_error: ${String(err)}` };
    }
    return { isValid: true, payer: transfer.from };
  };

  const settle = async (body: any): Promise<Record<string, unknown>> => {
    const req = (body?.paymentRequirements ?? {}) as PaymentRequirements;
    const xdrString = payloadXdr(body);
    if (!xdrString) return { success: false, errorReason: "missing_transaction" };
    let tx: Transaction | FeeBumpTransaction;
    try {
      tx = TransactionBuilder.fromXDR(xdrString, passphrase);
    } catch {
      return { success: false, errorReason: "bad_xdr" };
    }
    const transfer = findSacTransfer(tx);
    if (!transfer) return { success: false, errorReason: "no_sac_transfer" };
    // Submit as a fee-bump when the payload is a plain transaction: the inner
    // tx (and its Soroban auth signatures) is untouched, and the fee payer
    // covers the fee the buyer may not be able to afford.
    let toSend: Transaction | FeeBumpTransaction = tx;
    if (!(tx instanceof FeeBumpTransaction)) {
      const inner = tx as Transaction;
      const bump = TransactionBuilder.buildFeeBumpTransaction(
        feePayer.publicKey(),
        inner.fee,
        inner,
        passphrase,
      );
      bump.sign(feePayer);
      toSend = bump;
    }
    const sent = await server.sendTransaction(toSend);
    if (sent.status === rpc.Api.SendTransactionStatus.ERROR) {
      return { success: false, errorReason: `send_failed: ${sent.errorResult?.result().codes()?.().operation() ?? sent.status}` };
    }
    // Poll until the transaction is sealed (quickstart ~5 s ledgers).
    const hash = sent.hash;
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    for (;;) {
      const res = await server.getTransaction(hash);
      if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return {
          success: true,
          transaction: hash,
          network: req.network ?? NETWORK,
          payer: transfer.from,
        };
      }
      if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
        return { success: false, errorReason: "transaction_failed", transaction: hash };
      }
      if (Date.now() > deadline) {
        return { success: false, errorReason: "poll_timeout", transaction: hash };
      }
      await new Promise((r) => setTimeout(r, 1_000));
    }
  };

  const app = express();
  app.use(express.json({ limit: "256kb" }));
  app.get("/supported", (_req, res) => {
    calls.push({ kind: "supported" });
    res.json({
      kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK }],
      extensions: [],
      signers: {},
    });
  });
  app.post("/verify", async (req, res) => {
    calls.push({ kind: "verify", network: req.body?.paymentRequirements?.network, payload: req.body });
    const out = await verify(req.body);
    res.json(out);
  });
  app.post("/settle", async (req, res) => {
    calls.push({ kind: "settle", network: req.body?.paymentRequirements?.network, payload: req.body });
    const out = await settle(req.body);
    res.json(out);
  });
  app.get("/calls", (_req, res) => {
    res.json({ calls: calls.map((c) => ({ kind: c.kind, network: c.network })) });
  });

  const port = opts.port ?? Number(process.env.PORT ?? 4021);
  const http = await new Promise<Server>((resolve) => {
    const s = app.listen(port, "127.0.0.1", () => resolve(s));
  });
  console.log(JSON.stringify({ event: "local_facilitator_listening", port, network: NETWORK }));
  return {
    server: http,
    calls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        http.closeAllConnections();
        http.close((e) => (e ? reject(e) : resolve()));
      }),
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const portIdx = process.argv.indexOf("--port");
  const secret = process.env.LOCAL_FACILITATOR_SECRET;
  if (!secret) {
    console.error("LOCAL_FACILITATOR_SECRET is required");
    process.exit(2);
  }
  void localFacilitator({
    rpcUrl: process.env.STELLAR_LOCAL_RPC_URL ?? "http://localhost:8000/soroban/rpc",
    feePayerSecret: secret,
    ...(portIdx >= 0 ? { port: Number(process.argv[portIdx + 1]) } : {}),
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
