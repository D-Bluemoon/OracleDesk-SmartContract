import { rpc } from "@stellar/stellar-sdk";
import { createJournalRecord, type TransactionJournal } from "./journal.js";
import { feeChargedOf, journaledHashes, transactionFromJournal } from "./submit.js";

export interface ReconcileOutcome {
  id: string;
  result: "confirmed" | "failed" | "expired" | "unresolved";
  hash?: string;
  feeCharged?: bigint;
}

export async function reconcileJournal(
  journal: TransactionJournal,
  server: Pick<rpc.Server, "getTransaction" | "getAccount" | "getLatestLedger">,
  opts: { networkPassphrase: string; nowUnix: () => number },
): Promise<ReconcileOutcome[]> {
  await journal.open();
  const records = await journal.readAll();
  const openStages = new Set(["signed", "submitting", "submitted", "bumped", "uncertain"]);
  const out: ReconcileOutcome[] = [];

  for (const [id, last] of await journal.latestById()) {
    if (!openStages.has(last.stage)) continue;
    let resolved = false;
    for (const hash of journaledHashes(id, records)) {
      let response: Awaited<ReturnType<rpc.Server["getTransaction"]>>;
      try {
        response = await server.getTransaction(hash);
      } catch {
        continue;
      }
      if (response.status === "SUCCESS" || response.status === "FAILED") {
        const charged = feeChargedOf(response);
        await journal.append(createJournalRecord({
          id,
          stage: response.status === "SUCCESS" ? "confirmed" : "failed",
          hash,
          envelopeXdr: last.envelopeXdr,
          innerHash: last.innerHash,
          outerHash: last.outerHash,
          ...(charged ? { feeCharged: charged } : {}),
          dependsOn: last.dependsOn,
          kind: last.kind,
        }));
        out.push({
          id,
          result: response.status === "SUCCESS" ? "confirmed" : "failed",
          hash,
          ...(charged ? { feeCharged: BigInt(charged) } : {}),
        });
        resolved = true;
        break;
      }
    }
    if (resolved) continue;

    const first = records.find((record) => record.id === id && record.envelopeXdr);
    if (!first) {
      out.push({ id, result: "unresolved" });
      continue;
    }
    try {
      const tx = transactionFromJournal(first.envelopeXdr, opts.networkPassphrase);
      const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
      const account = await server.getAccount(tx.source);
      const consumed = BigInt(account.sequenceNumber()) >= BigInt(tx.sequence);
      if (maxTime > 0 && opts.nowUnix() > maxTime && !consumed) {
        await journal.append(createJournalRecord({
          id,
          stage: "expired",
          hash: last.hash,
          envelopeXdr: last.envelopeXdr,
          dependsOn: last.dependsOn,
          kind: last.kind,
        }));
        out.push({ id, result: "expired", hash: last.hash });
      } else {
        out.push({ id, result: "unresolved", hash: last.hash });
      }
    } catch {
      out.push({ id, result: "unresolved", hash: last.hash });
    }
  }
  return out;
}
