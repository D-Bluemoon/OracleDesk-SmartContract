import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { StrKey } from "@stellar/stellar-sdk";
import {
  assertTestnetPassphrase,
  resolveArgRefs,
  type ArgValue,
  type ContractName,
  type DeploymentManifest,
} from "./manifest.ts";
import { computePlan, formatPlanDiff, resolveRef, type PlanStep } from "./plan.ts";
import {
  migrateV1Record,
  readRecord,
  writeRecordAtomic,
  type DeploymentRecordV2,
  type HandoverRecord,
} from "./record.ts";
import { constructorArgsSha256, specForContract } from "./spec.ts";
import { sha256HexFile, type ContractLiveState, type LiveChainState, type StateProvider } from "./state.ts";
import { formatVerificationReport, verifyDeployment } from "./verify.ts";

/** Placeholder contract id for `${contracts.*}` refs that cannot resolve yet (#477). */
const PLACEHOLDER_CONTRACT = StrKey.encodeContract(Buffer.alloc(32));

export interface ApplyOptions {
  baseDir: string;
  recordPath: string;
  yes: boolean;
  allowRedeploy?: string[];
  stateProvider: StateProvider;
  executor?: StepExecutor;
}

export interface StepResult {
  contractId?: string;
  txHash?: string;
  ledger?: number;
  /** Handover bookkeeping written by schedule-accept steps (#477). */
  handover?: Record<string, HandoverRecord>;
  /** `record.handover` key whose timelock op just executed successfully. */
  handoverDone?: string;
}

export interface StepExecutor {
  execute(
    step: PlanStep,
    manifest: DeploymentManifest,
    record: DeploymentRecordV2,
    state: LiveChainState
  ): Promise<StepResult>;
}

/**
 * Executes deployment steps via the Stellar CLI using the configured testnet
 * identity name. Secret keys are never logged or written to disk.
 */
export class CliStepExecutor implements StepExecutor {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
  }

  private runStellar(args: string[]): string {
    return execFileSync("stellar", args, {
      cwd: this.baseDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  async execute(
    step: PlanStep,
    manifest: DeploymentManifest,
    record: DeploymentRecordV2,
    state: LiveChainState
  ): Promise<StepResult> {
    assertTestnetPassphrase(state.networkPassphrase);
    const deployerKey = manifest.identities.deployer;

    const refCtx = {
      deployer: record.deployer || state.deployerAddress,
      agent: record.agent || state.agentAddress,
      usdc: record.contracts.usdc ?? state.usdcId,
      contracts: Object.fromEntries(
        Object.entries(record.contracts).filter(([, v]) => typeof v === "string")
      ) as Partial<Record<ContractName, string>>,
    };
    // Fall back to live ids for contracts not yet in the record.
    for (const [name, live] of Object.entries(state.contracts) as [ContractName, ContractLiveState][]) {
      if (!refCtx.contracts[name] && live.id) refCtx.contracts[name] = live.id;
    }
    const resolveRefVal = (ref: string) => resolveRef(ref, refCtx);

    if (step.kind === "fund-identity") {
      this.runStellar(["keys", "fund", deployerKey, "--network", "testnet"]);
      return {};
    }

    if (step.kind === "restore") {
      this.runStellar([
        "contract",
        "restore",
        "--id",
        step.target,
        "--source-account",
        deployerKey,
        "--network",
        "testnet",
      ]);
      return {};
    }

    if (step.kind === "deploy" && step.target === "usdc") {
      const id = this.runStellar([
        "contract",
        "asset",
        "deploy",
        "--asset",
        `${manifest.collateral.kind === "self-issued" ? manifest.collateral.code : "USDC"}:${refCtx.deployer}`,
        "--source-account",
        deployerKey,
        "--network",
        "testnet",
      ]);
      return { contractId: id };
    }

    if (step.kind === "deploy") {
      const name = step.target as ContractName;
      const spec = manifest.contracts[name];
      if (!spec) throw new Error(`No manifest spec for ${name}`);
      const cliArgs = [
        "contract",
        "deploy",
        "--wasm",
        resolve(this.baseDir, spec.wasm),
        "--source-account",
        deployerKey,
        "--network",
        "testnet",
        "--",
      ];
      for (const [k, v] of Object.entries(spec.args ?? {})) {
        cliArgs.push(`--${k}`, cliArgValue(resolveArgRefs(v, (r) => {
          const out = resolveRefVal(r);
          // Unresolvable ${contracts.*} refs (forward references such as
          // market_core's treasury/resolver) deploy with a placeholder
          // address; the wiring steps set the real values afterwards.
          return out.startsWith("${") ? PLACEHOLDER_CONTRACT : out;
        })));
      }
      const id = this.runStellar(cliArgs);
      return { contractId: id };
    }

    // Timelock-routed wiring: schedule(target, fn, args) on the timelock (#477).
    if (step.kind === "invoke" && step.details?.["method"] === "timelock_schedule") {
      const target = resolveRefVal(String(step.details["contract"] ?? ""));
      const fn = String(step.details["fn"] ?? "");
      const wiringKey = typeof step.details["wiringKey"] === "string" ? step.details["wiringKey"] : undefined;
      const timelockAddr = resolveRefVal("${contracts.timelock}");
      const rawArgs = (step.details["args"] ?? {}) as Record<string, unknown>;
      const scvalArgs = Object.values(rawArgs).map((v) => ({ address: resolveRefVal(String(v)) }));
      const out = this.runStellar([
        "contract",
        "invoke",
        "--id",
        timelockAddr,
        "--source-account",
        deployerKey,
        "--network",
        "testnet",
        "--",
        "schedule",
        "--target",
        target,
        "--fn_name",
        fn,
        "--args",
        JSON.stringify(scvalArgs),
      ]);
      const opId = extractU64(out);
      const delay = Number(manifest.contracts.timelock?.args?.["default_delay"] ?? 86_400);
      const eta = Math.floor(Date.now() / 1000) + delay;
      return { handover: { [wiringKey ?? `${fn}`]: { opId, eta } } };
    }

    if (step.kind === "invoke" && step.details?.["method"] === "timelock_execute") {
      const opId = String(step.details["opId"] ?? "");
      this.runStellar([
        "contract",
        "invoke",
        "--id",
        resolveRefVal("${contracts.timelock}"),
        "--source-account",
        deployerKey,
        "--network",
        "testnet",
        "--",
        "execute",
        "--id",
        opId,
      ]);
      const wiringKey = typeof step.details["wiringKey"] === "string" ? step.details["wiringKey"] : undefined;
      return wiringKey ? { handoverDone: wiringKey } : {};
    }

    // Admin handover steps (#477).
    if (step.kind === "invoke" && typeof step.details?.["handover"] === "string") {
      const name = String(step.details["handover"]) as ContractName;
      const op = String(step.details["op"] ?? "");
      const contractAddr = resolveRefVal(String(step.details["contract"] ?? ""));
      const timelockId = refCtx.contracts.timelock ?? record.contracts.timelock;
      if (!timelockId) throw new Error("timelock contract id is required for admin handover");

      if (op === "schedule") {
        const out = this.runStellar([
          "contract",
          "invoke",
          "--id",
          timelockId,
          "--source-account",
          deployerKey,
          "--network",
          "testnet",
          "--",
          "schedule",
          "--target",
          contractAddr,
          "--fn_name",
          "accept_admin",
          "--args",
          "[]",
        ]);
        const opId = extractU64(out);
        const delay = Number(manifest.contracts.timelock?.args?.["default_delay"] ?? 86_400);
        const eta = Math.floor(Date.now() / 1000) + delay;
        return { handover: { [name]: { opId: String(opId), eta } } };
      }
      if (op === "propose") {
        const newAdmin = resolveRefVal(String(step.details["newAdmin"] ?? ""));
        this.runStellar([
          "contract",
          "invoke",
          "--id",
          contractAddr,
          "--source-account",
          deployerKey,
          "--network",
          "testnet",
          "--",
          "propose_admin",
          "--new_admin",
          newAdmin,
        ]);
        return {};
      }
      if (op === "execute") {
        const opId = String(step.details["opId"] ?? "");
        this.runStellar([
          "contract",
          "invoke",
          "--id",
          timelockId,
          "--source-account",
          deployerKey,
          "--network",
          "testnet",
          "--",
          "execute",
          "--id",
          opId,
        ]);
        return {};
      }
      throw new Error(`Unknown handover op '${op}' for ${name}`);
    }

    if (step.kind === "invoke" && step.id === "set-resolver") {
      const mc = record.contracts.market_core!;
      const resolver = record.contracts.resolver!;
      this.runStellar([
        "contract",
        "invoke",
        "--id",
        mc,
        "--source-account",
        deployerKey,
        "--network",
        "testnet",
        "--",
        "propose_resolver",
        "--resolver",
        resolver,
      ]);
      this.runStellar([
        "contract",
        "invoke",
        "--id",
        resolver,
        "--source-account",
        deployerKey,
        "--network",
        "testnet",
        "--",
        "accept_market_core_role",
      ]);
      return {};
    }

    if (step.kind === "invoke" && step.id === "set-treasury") {
      const mc = record.contracts.market_core!;
      const treasury = record.contracts.treasury!;
      this.runStellar([
        "contract",
        "invoke",
        "--id",
        mc,
        "--source-account",
        deployerKey,
        "--network",
        "testnet",
        "--",
        "propose_treasury",
        "--treasury",
        treasury,
      ]);
      this.runStellar([
        "contract",
        "invoke",
        "--id",
        treasury,
        "--source-account",
        deployerKey,
        "--network",
        "testnet",
        "--",
        "accept_market_core_role",
      ]);
      return {};
    }

    if (step.kind === "register") {
      const agent = String(step.details?.["agent"] ?? refCtx.agent);
      this.runStellar([
        "contract",
        "invoke",
        "--id",
        record.contracts.reasoning_registry!,
        "--source-account",
        deployerKey,
        "--network",
        "testnet",
        "--",
        "register_agent",
        "--agent",
        agent,
      ]);
      return {};
    }

    if (step.kind === "mint") {
      const amount = String(step.details?.["amount"] ?? manifest.funding.treasury_min_balance);
      this.runStellar([
        "contract",
        "invoke",
        "--id",
        record.contracts.usdc!,
        "--source-account",
        deployerKey,
        "--network",
        "testnet",
        "--",
        "mint",
        "--to",
        refCtx.deployer,
        "--amount",
        amount,
      ]);
      this.runStellar([
        "contract",
        "invoke",
        "--id",
        record.contracts.treasury!,
        "--source-account",
        deployerKey,
        "--network",
        "testnet",
        "--",
        "deposit",
        "--from",
        refCtx.deployer,
        "--amount",
        amount,
      ]);
      return {};
    }

    return {};
  }
}

/** Serializes an ArgValue for stellar-cli flags (#477). */
function cliArgValue(v: ArgValue): string {
  if (v === null) return "null";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

/** Extracts a u64 result (op id) from `stellar contract invoke` output (#477). */
function extractU64(output: string): string {
  const match = output.match(/"result"\s*:\s*("?)(\d+)\1/) ?? output.match(/(\d+)/);
  if (!match) throw new Error(`Could not parse op id from timelock output: ${output}`);
  return match[2] ?? match[1];
}

/**
 * Applies a deployment plan step-by-step, writing progress atomically to the v2
 * deployment record after every step so interrupted runs resume cleanly.
 */
export async function applyPlan(
  manifest: DeploymentManifest,
  options: ApplyOptions
): Promise<{ applied: number; verified: boolean }> {
  const rawRecord = readRecord(options.recordPath);
  const initialState = await options.stateProvider.readState(manifest, rawRecord);
  const plan = computePlan(manifest, initialState, { allowRedeploy: options.allowRedeploy });

  console.log(formatPlanDiff(plan));

  if (plan.blocked) {
    throw new Error("Deployment plan is blocked; resolve blocked steps before applying.");
  }
  if (plan.steps.length === 0) {
    return { applied: 0, verified: true };
  }
  if (!options.yes) {
    throw new Error("Refusing to apply without --yes flag.");
  }

  const record: DeploymentRecordV2 = migrateV1Record(rawRecord);
  record.deployer = initialState.deployerAddress || record.deployer;
  record.agent = initialState.agentAddress || record.agent;

  const executor = options.executor ?? new CliStepExecutor(options.baseDir);
  let applied = 0;

  for (const step of plan.steps) {
    if (step.kind === "manual") {
      console.warn(`Manual action required: ${step.reason}`);
      continue;
    }

    const result = await executor.execute(step, manifest, record, initialState);
    const now = new Date().toISOString();

    if (step.kind === "deploy" && result.contractId) {
      record.contracts[step.target] = result.contractId;
      if (step.target !== "usdc") {
        const contractName = step.target as ContractName;
        const spec = manifest.contracts[contractName];
        const wasmPath = resolve(options.baseDir, spec.wasm);
        record.contracts_meta[contractName] = {
          wasm_hash: initialState.localWasmHashes[contractName] || sha256HexFile(wasmPath),
          deployed_ledger: result.ledger ?? 0,
          deploy_tx: result.txHash ?? "",
          constructor_args_sha256: spec
            ? constructorArgsSha256(specForContract(contractName, spec, options.baseDir), spec.args ?? {})
            : undefined,
        };
      }
    } else if (step.id === "set-resolver" || step.id === "set-treasury") {
      record.wired = true;
    } else if (step.kind === "register") {
      record.agent_registered = true;
    } else if (step.kind === "mint") {
      record.treasury_funded_amount = manifest.funding.treasury_min_balance;
    }

    // Merge handover bookkeeping returned by schedule steps (#477).
    if (result.handover) {
      record.handover = { ...record.handover, ...result.handover };
    }
    if (result.handoverDone && record.handover?.[result.handoverDone]) {
      record.handover[result.handoverDone].done = true;
    }
    // Mark propose steps as sent so subsequent runs skip them (#477).
    const handoverName = step.details?.["handover"];
    if (typeof handoverName === "string" && step.details?.["op"] === "propose" && record.handover?.[handoverName]) {
      record.handover[handoverName].proposed = true;
    }

    record.last_deployed_at = now;
    record.history.push({
      step_id: step.id,
      kind: step.kind,
      tx_hash: result.txHash,
      ledger: result.ledger,
      at: now,
    });

    // Atomic checkpoint after every step for crash-safe resumption.
    writeRecordAtomic(options.recordPath, record);
    applied += 1;
  }

  const postState = await options.stateProvider.readState(manifest, record);
  const verification = verifyDeployment(manifest, postState, { baseDir: options.baseDir, record });
  console.log(formatVerificationReport(verification));
  if (!verification.ok) {
    throw new Error("Post-apply verification failed.");
  }
  return { applied, verified: true };
}
