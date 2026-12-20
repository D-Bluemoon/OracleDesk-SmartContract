/**
 * x402 buyer for the local x402 payment round-trip (#481).
 *
 *   npx tsx scripts/e2e/x402-buy.ts \
 *     --url http://127.0.0.1:8400 \
 *     --trace <traceId> \
 *     --buyer <stellar-key-name-or-S-secret> \
 *     --usdc <sac-contract-id> \
 *     [--rpc http://127.0.0.1:8000] [--refund]
 *
 * Pays `GET /traces/:traceId` over stellar:local: builds a SAC `transfer`
 * authorization tx to the server's payTo, submits the payment payload,
 * verifies the returned receipt against /.well-known/oracledesk-x402-keys.json
 * and prints {paymentId, settlementTx, payer, payTo, amount, traceHash,
 * receiptValid, buyerDelta, payToDelta} as JSON. `--refund` additionally
 * calls the admin refund endpoint (X402_ADMIN_TOKEN from the environment)
 * after delivery.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  Address,
  BASE_FEE,
  Contract,
  FeeBumpTransaction,
  Keypair,
  nativeToScVal,
  Networks,
  rpc,
  scValToNative,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import {
  KEYS_PATH,
  verifyReceipt,
  type ReceiptKeySet,
} from "../../x402/receipt.js";

/** payment-ledger's paymentIdentity, inlined to avoid the sqlite import. */
function paymentIdOf(payload: {
  accepted: { network: string };
  payload: { transaction: string };
}): string {
  const parsed = TransactionBuilder.fromXDR(
    payload.payload.transaction.replace(/\s/g, ""),
    Networks.STANDALONE,
  );
  const tx =
    parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
  return createHash("sha256")
    .update(`${payload.accepted.network}\n${tx.hash().toString("hex")}`)
    .digest("hex");
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function required(name: string): string {
  const v = arg(name);
  if (!v) throw new Error(`missing --${name}`);
  return v;
}

function secretFor(value: string): string {
  if (value.startsWith("S")) return value;
  const out = execFileSync("stellar", ["keys", "secret", value], {
    encoding: "utf8",
  });
  const match = out.match(/S[A-Z2-7]{50,}/);
  if (!match) throw new Error(`could not read secret for key ${value}`);
  return match[0];
}

interface Requirement {
  scheme: string;
  network: string;
  asset?: string;
  payTo: string;
  amount: string;
  maxTimeoutSeconds: number;
  extra?: { paymentFlow?: string };
}

function b64urlDecode(s: string): Uint8Array {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function decodePaymentResponse(header: string | undefined): {
  settlementTx?: string;
} {
  if (!header) return {};
  try {
    return JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  } catch {
    try {
      return JSON.parse(header);
    } catch {
      return {};
    }
  }
}

/** Read-only SEP-41 balance simulation (same pattern as the agent adapter). */
async function sacBalance(
  server: rpc.Server,
  token: string,
  address: string,
): Promise<bigint | null> {
  try {
    const account = await server.getAccount(address);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: Networks.STANDALONE,
    })
      .addOperation(
        new Contract(token).call(
          "balance",
          new Address(address).toScVal(),
        ),
      )
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) return null;
    const v = scValToNative(sim.result.retval);
    return v == null ? null : BigInt(v as bigint);
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  // paymentIdentity only accepts stellar:local under this flag.
  process.env.X402_LOCAL_NETWORK ??= "1";
  const url = required("url").replace(/\/$/, "");
  const traceId = required("trace");
  const buyerSecret = secretFor(required("buyer"));
  const usdc = required("usdc");
  const rpcUrl = arg("rpc") ?? "http://127.0.0.1:8000";
  const wantRefund = process.argv.includes("--refund");

  const server = new rpc.Server(rpcUrl, { allowHttp: true });
  const buyer = Keypair.fromSecret(buyerSecret);

  // 1. Discover the price (also yields payTo for the balance baselines).
  const probe = await fetch(`${url}/traces/${traceId}`);
  const status = probe.status;
  const paymentRequired = probe.headers.get("payment-required");
  if (status !== 402 || !paymentRequired) {
    throw new Error(`expected 402 payment-required, got ${status}`);
  }
  const requirements = (
    JSON.parse(Buffer.from(paymentRequired, "base64").toString("utf8")) as {
      accepts: Requirement[];
    }
  ).accepts;
  const accepted =
    requirements.find((r) => r.network === "stellar:local") ?? requirements[0];
  if (!accepted) throw new Error("no payment requirement offered");
  const buyerBefore = await sacBalance(server, usdc, buyer.publicKey());
  const payToBefore = await sacBalance(server, usdc, accepted.payTo);

  // 2. Build + sign the payment authorization transaction.
  const account = await server.getAccount(buyer.publicKey());
  const contract = new Contract(usdc);
  const callOp = contract.call(
    "transfer",
    new Address(buyer.publicKey()).toScVal(),
    new Address(accepted.payTo).toScVal(),
    nativeToScVal(BigInt(accepted.amount), { type: "i128" }),
  );
  let tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: Networks.STANDALONE,
  })
    .addOperation(callOp)
    .setTimeout(accepted.maxTimeoutSeconds)
    .build();
  tx = (await server.prepareTransaction(tx)) as typeof tx;
  tx.sign(buyer);
  const txXdr = tx.toXDR();

  const payload = {
    x402Version: 2,
    accepted,
    payload: { transaction: txXdr },
  };
  const paymentSignature = Buffer.from(
    JSON.stringify(payload),
    "utf8",
  ).toString("base64");
  const paymentId = paymentIdOf(payload);

  // 3. Retry the paid request.
  const paid = await fetch(`${url}/traces/${traceId}`, {
    headers: { "payment-signature": paymentSignature },
  });
  if (paid.status !== 200) {
    const text = await paid.text();
    throw new Error(`payment rejected: ${paid.status} ${text.slice(0, 400)}`);
  }
  const body = (await paid.json()) as {
    traceId?: string;
    traceHash?: string;
    content?: unknown;
    receipt?: string;
  };
  const settlement = decodePaymentResponse(
    paid.headers.get("payment-response") ?? undefined,
  );
  const receipt =
    paid.headers.get("x-oracledesk-receipt") ?? body.receipt ?? undefined;

  // 4. Verify the receipt against the published keys.
  let receiptValid = false;
  if (receipt) {
    const keysRes = await fetch(`${url}${KEYS_PATH}`);
    if (keysRes.ok) {
      const keySet = (await keysRes.json()) as ReceiptKeySet;
      receiptValid = (await verifyReceipt(receipt, keySet)).ok;
    }
  }

  const payToAfter = await sacBalance(server, usdc, accepted.payTo);
  const buyerAfter = await sacBalance(server, usdc, buyer.publicKey());

  const out = {
    paymentId,
    settlementTx: settlement.settlementTx ?? null,
    payer: accepted.payTo,
    payTo: accepted.payTo,
    buyer: buyer.publicKey(),
    amount: accepted.amount,
    asset: accepted.asset ?? null,
    network: accepted.network,
    traceHash: body.traceHash ?? null,
    traceId: body.traceId ?? traceId,
    receiptValid,
    buyerDelta:
      buyerBefore != null && buyerAfter != null
        ? (buyerAfter - buyerBefore).toString()
        : null,
    payToDelta:
      payToBefore != null && payToAfter != null
        ? (payToAfter - payToBefore).toString()
        : null,
  };
  // 5. Optional admin refund of the delivered payment: approve (covers the
  // manual-review path; auto-approved refunds skip this), then wait for the
  // refund sweeper to land the return transfer.
  let refund: Record<string, unknown> | undefined;
  if (wantRefund) {
    const token = process.env.X402_ADMIN_TOKEN;
    if (!token) throw new Error("--refund requires X402_ADMIN_TOKEN");
    const adminBase = arg("admin-url") ?? url;
    const auth = { authorization: `Bearer ${token}` };
    const approve = await fetch(
      `${adminBase}/admin/refunds/${paymentId}/approve`,
      { method: "POST", headers: auth },
    );
    // 409 just means the refund was already auto-approved.
    if (!approve.ok && approve.status !== 409) {
      throw new Error(`refund approve failed: ${approve.status}`);
    }
    const deadline = Date.now() + 120_000;
    for (;;) {
      const res = await fetch(`${adminBase}/admin/payments/${paymentId}`, {
        headers: auth,
      });
      if (!res.ok) throw new Error(`admin read failed: ${res.status}`);
      const entry = (await res.json()) as { state?: string; refundTx?: string };
      if (entry.state === "refunded") {
        refund = { state: entry.state, refundTx: entry.refundTx ?? null };
        break;
      }
      if (Date.now() > deadline) {
        refund = { state: entry.state ?? "unknown", refundTx: null, timedOut: true };
        break;
      }
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }
  console.log(JSON.stringify({ ...out, refund }));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
