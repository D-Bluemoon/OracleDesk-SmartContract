/**
 * Channel-account maintenance task (#546):
 * - tops up channels whose native balance is below AGENT_CHANNEL_MIN_XLM
 *   (from the agent account to AGENT_CHANNEL_TOPUP_XLM)
 * - retires channels listed in AGENT_CHANNEL_RETIRE once they have no
 *   in-flight lease
 *
 * Runs every 10 minutes. Skipped entirely when no channel pool is configured.
 */
import { Asset, Keypair, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import type { ChannelConfig } from "../../core/config.js";
import type { ChannelPool } from "../../stellar/channels.js";
import type { Task, TaskContext } from "../runtime.js";

export interface ChannelTaskDeps {
  pool: ChannelPool;
  cfg: ChannelConfig;
  server: rpc.Server;
  agentSecret: string;
  networkPassphrase: string;
}

function makeChannelsTask(deps: ChannelTaskDeps): Task {
  return {
    name: "channels",
    intervalMs: 10 * 60 * 1000,
    run: async (ctx: TaskContext): Promise<void> => {
      const { pool, cfg, server, agentSecret, networkPassphrase } = deps;
      const agentKeypair = Keypair.fromSecret(agentSecret);
      const agentAddress = agentKeypair.publicKey();

      // Retire channels whose address appears in AGENT_CHANNEL_RETIRE and have no active lease.
      for (const address of cfg.retire) {
        if (!pool.isBusy(address)) {
          pool.retire(address);
          ctx.log.info("CHANNEL_RETIRED", { address });
        }
      }

      // Top up channels below the minimum balance.
      for (const channel of pool.all()) {
        if (channel.retired) continue;

        let nativeBalance = 0n;
        try {
          const account = await server.getAccount(channel.address);
          // AccountResponse may expose balances via the base horizon Account shape.
          const balances: { asset_type: string; balance: string }[] =
            (account as unknown as { balances: { asset_type: string; balance: string }[] }).balances ?? [];
          const nativeEntry = balances.find((b) => b.asset_type === "native");
          if (nativeEntry) {
            // Balance is in XLM (string "123.4567890"); convert to stroops.
            nativeBalance = BigInt(Math.round(parseFloat(nativeEntry.balance) * 10_000_000));
          }
        } catch {
          ctx.log.warn("CHANNEL_BALANCE_FETCH_FAILED", { address: channel.address });
          continue;
        }

        if (nativeBalance >= cfg.minXlmStroops) continue;

        const topupStroops = cfg.topupXlmStroops - nativeBalance;
        const topupXlm = (Number(topupStroops) / 10_000_000).toFixed(7);

        ctx.log.info("CHANNEL_TOPUP", { address: channel.address, currentStroops: nativeBalance, topupStroops });

        await ctx.submit(async () => {
          const agentAccount = await server.getAccount(agentAddress);
          const tx = new TransactionBuilder(agentAccount, {
            fee: "100",
            networkPassphrase,
          })
            .addOperation(
              Operation.payment({
                destination: channel.address,
                asset: Asset.native(),
                amount: topupXlm,
              }),
            )
            .setTimeout(180)
            .build();

          tx.sign(agentKeypair);
          await server.sendTransaction(tx);
        }, `channel-topup:${channel.address}`);
      }
    },
  };
}

/** Stub task for runtimes that do not configure channels.
 * Replaced by makeChannelsTask when AGENT_CHANNEL_SECRETS is set. */
export const channelsTask: Task = {
  name: "channels",
  intervalMs: 10 * 60 * 1000,
  run: async (_ctx: TaskContext): Promise<void> => {
    // No-op when channels are not configured.
  },
};

export { makeChannelsTask };
