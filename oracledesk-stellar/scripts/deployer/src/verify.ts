import { assertTestnetPassphrase, type ContractName, type DeploymentManifest } from "./manifest.ts";
import { resolveRef } from "./plan.ts";
import type { DeploymentRecordV1 } from "./record.ts";
import { constructorArgsSha256, specForContract } from "./spec.ts";
import type { LiveChainState } from "./state.ts";

export interface VerificationMismatch {
  invariant: string;
  expected: string;
  actual: string;
}

export interface VerificationResult {
  ok: boolean;
  mismatches: VerificationMismatch[];
}

/**
 * Verifies post-deployment invariants against live chain state:
 * - market_core Config matches manifest (resolver, treasury, collateral, fee, paused)
 * - treasury RiskConfig.market_core == market_core and collateral == usdc
 * - resolver instance MarketCore == market_core
 * - reasoning_registry reports every manifest agent as registered
 * - treasury balance >= funding.treasury_min_balance
 */
export interface VerifyOptions {
  /** Repo root used to load contract specs from local wasm (#477). */
  baseDir?: string;
  /** Deployment record; `contracts_meta[*].constructor_args_sha256` is compared when present. */
  record?: DeploymentRecordV1;
}

export function verifyDeployment(
  manifest: DeploymentManifest,
  state: LiveChainState,
  options: VerifyOptions = {}
): VerificationResult {
  assertTestnetPassphrase(state.networkPassphrase);
  const mismatches: VerificationMismatch[] = [];

  const mcId = state.contracts.market_core.id ?? "";
  const resolverId = state.contracts.resolver.id ?? "";
  const treasuryId = state.contracts.treasury.id ?? "";
  const usdcId = state.usdcId ?? "";

  const refCtx = {
    deployer: state.deployerAddress,
    agent: state.agentAddress,
    usdc: usdcId,
    contracts: {
      market_core: mcId,
      resolver: resolverId,
      treasury: treasuryId,
      reasoning_registry: state.contracts.reasoning_registry.id,
      timelock: state.contracts.timelock?.id,
    },
  };

  for (const name of ["market_core", "resolver", "treasury", "reasoning_registry", "timelock"] as const) {
    if (state.contracts[name]?.status !== "present") {
      mismatches.push({
        invariant: `contracts.${name}.status`,
        expected: "present",
        actual: state.contracts[name]?.status ?? "absent",
      });
    }
  }

  // Per-contract wasm hash and constructor-args drift (#477). Records written
  // before these fields existed simply lack the hash — treated as unknown,
  // never as drifted.
  if (options.baseDir) {
    const meta = (options.record as { contracts_meta?: Record<string, { constructor_args_sha256?: string }> } | undefined)
      ?.contracts_meta;
    for (const name of Object.keys(manifest.contracts) as ContractName[]) {
      const spec = manifest.contracts[name];
      const live = state.contracts[name];
      if (!spec || live?.status !== "present") continue;
      const localHash = state.localWasmHashes[name];
      if (localHash && live.wasmHash && localHash !== live.wasmHash) {
        mismatches.push({
          invariant: `contracts.${name}.wasm_hash`,
          expected: localHash,
          actual: live.wasmHash,
        });
      }
      const recorded = meta?.[name]?.constructor_args_sha256;
      if (recorded) {
        try {
          const expected = constructorArgsSha256(
            specForContract(name, spec, options.baseDir),
            spec.args ?? {}
          );
          if (expected !== recorded) {
            mismatches.push({
              invariant: `contracts.${name}.constructor_args_sha256`,
              expected,
              actual: recorded,
            });
          }
        } catch {
          // Missing/unreadable wasm: the plan's spec check reports this.
        }
      }
    }
  }

  // A market_core wiring migration routed through the timelock is legitimately
  // mid-flight: the stored resolver/treasury only converge after the last
  // scheduled op executes (#477).
  const wiringInFlight = Object.entries(state.handover ?? {}).some(
    ([k, v]) => k.startsWith("wiring:") && v.done !== true
  );

  if (!state.marketCoreConfig) {
    mismatches.push({
      invariant: "market_core.get_config()",
      expected: "readable Config",
      actual: "missing",
    });
  } else {
    const expectedResolver = resolveRef(manifest.wiring.market_core.resolver, refCtx);
    const expectedTreasury = resolveRef(manifest.wiring.market_core.treasury, refCtx);
    if (!wiringInFlight && state.marketCoreConfig.resolver !== expectedResolver) {
      mismatches.push({
        invariant: "market_core.Config.resolver",
        expected: expectedResolver,
        actual: state.marketCoreConfig.resolver,
      });
    }
    if (!wiringInFlight && state.marketCoreConfig.treasury !== expectedTreasury) {
      mismatches.push({
        invariant: "market_core.Config.treasury",
        expected: expectedTreasury,
        actual: state.marketCoreConfig.treasury,
      });
    }
    if (state.marketCoreConfig.collateral !== usdcId) {
      mismatches.push({
        invariant: "market_core.Config.collateral",
        expected: usdcId,
        actual: state.marketCoreConfig.collateral,
      });
    }
    if (state.marketCoreConfig.default_fee_bps !== manifest.wiring.market_core.default_fee_bps) {
      mismatches.push({
        invariant: "market_core.Config.default_fee_bps",
        expected: String(manifest.wiring.market_core.default_fee_bps),
        actual: String(state.marketCoreConfig.default_fee_bps),
      });
    }
    if (state.marketCoreConfig.paused !== manifest.wiring.market_core.paused) {
      mismatches.push({
        invariant: "market_core.Config.paused",
        expected: String(manifest.wiring.market_core.paused),
        actual: String(state.marketCoreConfig.paused),
      });
    }
  }

  if (!state.treasuryConfig) {
    mismatches.push({
      invariant: "treasury.get_config()",
      expected: "readable RiskConfig",
      actual: "missing",
    });
  } else {
    if (state.treasuryConfig.market_core !== mcId) {
      mismatches.push({
        invariant: "treasury.RiskConfig.market_core",
        expected: mcId,
        actual: state.treasuryConfig.market_core,
      });
    }
    if (state.treasuryConfig.collateral !== usdcId) {
      mismatches.push({
        invariant: "treasury.RiskConfig.collateral",
        expected: usdcId,
        actual: state.treasuryConfig.collateral,
      });
    }
    if (state.marketCoreConfig && state.treasuryConfig.collateral !== state.marketCoreConfig.collateral) {
      mismatches.push({
        invariant: "treasury.collateral == market_core.collateral",
        expected: state.marketCoreConfig.collateral,
        actual: state.treasuryConfig.collateral,
      });
    }
  }

  if (!state.resolverInstance) {
    mismatches.push({
      invariant: "resolver.instance.MarketCore",
      expected: mcId,
      actual: "unreadable",
    });
  } else if (state.resolverInstance.market_core !== mcId) {
    mismatches.push({
      invariant: "resolver.instance.MarketCore",
      expected: mcId,
      actual: state.resolverInstance.market_core,
    });
  }

  // Admin handover: when admin.handover is enabled, handover-capable
  // contracts must end up administered by the timelock. A pending (scheduled,
  // not yet executed) handover is not a mismatch — it is in flight (#477).
  if (manifest.admin?.handover) {
    const timelockAddr = resolveRef("${contracts.timelock}", refCtx);
    for (const name of ["market_core", "resolver", "reasoning_registry"] as const) {
      const admin =
        name === "market_core"
          ? state.marketCoreConfig?.admin ?? state.admins?.market_core?.admin
          : name === "resolver"
            ? state.resolverInstance?.admin ?? state.admins?.resolver?.admin
            : state.admins?.reasoning_registry?.admin;
      const pending = state.handover?.[name];
      // Still inside the timelock delay window: handover is legitimately in
      // flight. Past eta with the old admin still in place is a real mismatch.
      const inFlight =
        pending !== undefined &&
        admin !== timelockAddr &&
        (state.nowUnix === undefined || state.nowUnix < pending.eta);
      if (!inFlight && admin !== undefined && admin !== timelockAddr) {
        mismatches.push({
          invariant: `${name}.admin == timelock`,
          expected: timelockAddr,
          actual: admin,
        });
      }
    }
  }

  for (const agentRef of manifest.registry.agents) {
    const agentAddr = resolveRef(agentRef, refCtx);
    if (!state.registeredAgents[agentAddr]) {
      mismatches.push({
        invariant: `reasoning_registry.is_registered(${agentAddr})`,
        expected: "true",
        actual: "false",
      });
    }
  }

  const minBalance = BigInt(manifest.funding.treasury_min_balance);
  const actualBalance = BigInt(state.treasuryBalance ?? "0");
  if (actualBalance < minBalance) {
    mismatches.push({
      invariant: "treasury.balance >= funding.treasury_min_balance",
      expected: `>= ${minBalance}`,
      actual: actualBalance.toString(),
    });
  }

  return { ok: mismatches.length === 0, mismatches };
}

export function formatVerificationReport(result: VerificationResult): string {
  if (result.ok) {
    return "Verification passed: all deployment invariants hold.";
  }
  const lines = ["Verification failed — mismatches:", "| Invariant | Expected | Actual |", "| --- | --- | --- |"];
  for (const m of result.mismatches) {
    lines.push(`| ${m.invariant} | ${m.expected} | ${m.actual} |`);
  }
  return lines.join("\n");
}
