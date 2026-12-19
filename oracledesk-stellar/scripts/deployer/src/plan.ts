import {
  assertTestnetPassphrase,
  collectRefs,
  type ArgValue,
  type ContractName,
  type DeploymentManifest,
} from "./manifest.ts";
import { deployOrder } from "./graph.ts";
import { checkConstructorArgs, specForContract, type ArgIssue } from "./spec.ts";
import type { ContractLiveState, LiveChainState } from "./state.ts";

export type StepKind =
  | "fund-identity"
  | "restore"
  | "deploy"
  | "invoke"
  | "register"
  | "mint"
  | "manual"
  | "blocked";

export interface PlanStep {
  id: string;
  kind: StepKind;
  target: string;
  reason: string;
  dependsOn: string[];
  details?: Record<string, unknown>;
}

export interface PlanOptions {
  allowRedeploy?: string[];
  /** Repo root used to load contract specs from local wasm (#477). */
  baseDir?: string;
}

export interface DeploymentPlan {
  steps: PlanStep[];
  blocked: boolean;
  /** Exit code convention: 0 = no changes, 2 = pending changes, 1 = blocked */
  exitCode: 0 | 1 | 2;
}

const REF_PATTERN = /^\$\{(contracts|identities)\.([a-z_]+)\}$/;

export function resolveRef(
  ref: string,
  ctx: {
    deployer: string;
    agent: string;
    usdc?: string;
    contracts: Partial<Record<ContractName, string | undefined>>;
  }
): string {
  const m = REF_PATTERN.exec(ref);
  if (!m) return ref;
  const [, group, name] = m;
  if (group === "identities") {
    if (name === "deployer") return ctx.deployer;
    if (name === "agent") return ctx.agent;
    return ref;
  }
  if (name === "usdc") return ctx.usdc ?? ref;
  return ctx.contracts[name as ContractName] ?? ref;
}

function liveOf(state: LiveChainState, name: ContractName): ContractLiveState {
  return state.contracts[name] ?? { status: "absent" };
}

/** Current admin of a handover-capable contract, from live state (#477). */
function liveAdmin(state: LiveChainState, name: ContractName): string | undefined {
  switch (name) {
    case "market_core":
      return state.marketCoreConfig?.admin ?? state.admins?.market_core?.admin;
    case "resolver":
      return state.resolverInstance?.admin ?? state.admins?.resolver?.admin;
    case "reasoning_registry":
      return state.admins?.reasoning_registry?.admin;
    default:
      return state.admins?.[name]?.admin;
  }
}

const HANDOVER_TARGETS: readonly ContractName[] = [
  "market_core",
  "resolver",
  "reasoning_registry",
];

/**
 * Computes an ordered, deterministic deployment plan from the declarative
 * manifest and live chain state. Refuses non-testnet network passphrases.
 * Constructor args are checked against each contract's spec before any
 * on-chain step is emitted (#477).
 */
export function computePlan(
  manifest: DeploymentManifest,
  state: LiveChainState,
  options: PlanOptions = {}
): DeploymentPlan {
  assertTestnetPassphrase(state.networkPassphrase);

  const allowRedeploy = new Set(options.allowRedeploy ?? []);
  const steps: PlanStep[] = [];
  const redeployed = new Set<ContractName | "usdc">();

  // 0. Spec-check every manifest contract's constructor args. Any mismatch
  // blocks the whole plan before a single on-chain step (#477).
  const argIssues: ArgIssue[] = [];
  if (options.baseDir) {
    for (const name of Object.keys(manifest.contracts) as ContractName[]) {
      const spec = manifest.contracts[name];
      if (!spec) continue;
      try {
        const contractSpec = specForContract(name, spec, options.baseDir);
        argIssues.push(...checkConstructorArgs(name, contractSpec, spec.args ?? {}));
      } catch (err) {
        argIssues.push({
          contract: name,
          name: "",
          problem: "wasm",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  const issuesByContract = new Map<ContractName, ArgIssue[]>();
  for (const issue of argIssues) {
    const list = issuesByContract.get(issue.contract) ?? [];
    list.push(issue);
    issuesByContract.set(issue.contract, list);
  }
  for (const [name, issues] of issuesByContract) {
    const detail = issues
      .map((i) => (i.name ? `${i.name}: ${i.problem} (${i.detail})` : `${i.problem}: ${i.detail}`))
      .join("; ");
    steps.push({
      id: `blocked-args-${name}`,
      kind: "blocked",
      target: name,
      reason: `Constructor args for ${name} fail the contract spec: ${detail}`,
      dependsOn: [],
    });
  }
  const argsBlocked = argIssues.length > 0;

  // 1. After a testnet reset, the deployer account itself may no longer exist.
  if (!state.deployerAccountExists) {
    steps.push({
      id: "fund-deployer",
      kind: "fund-identity",
      target: manifest.identities.deployer,
      reason: "Deployer account is absent on testnet (e.g., fresh identity or testnet reset); fund via friendbot",
      dependsOn: [],
    });
  }

  const fundDeps = state.deployerAccountExists ? [] : ["fund-deployer"];

  // 2. Collateral SAC (self-issued USDC or existing asset ID)
  if (manifest.collateral.kind === "self-issued") {
    if (state.usdcStatus === "archived") {
      steps.push({
        id: "restore-usdc",
        kind: "restore",
        target: state.usdcId ?? "usdc",
        reason: "Collateral USDC contract instance is archived on ledger and must be restored",
        dependsOn: [...fundDeps],
      });
    } else if (state.usdcStatus === "absent") {
      redeployed.add("usdc");
      steps.push({
        id: "deploy-usdc",
        kind: "deploy",
        target: "usdc",
        reason: "Self-issued USDC SAC is absent on chain",
        dependsOn: [...fundDeps],
        details: { code: manifest.collateral.code, issuer: state.deployerAddress },
      });
    }
  } else if (state.usdcStatus === "absent") {
    steps.push({
      id: "blocked-usdc",
      kind: "blocked",
      target: manifest.collateral.id,
      reason: `Configured existing collateral contract ${manifest.collateral.id} is absent on chain`,
      dependsOn: [],
    });
  }

  const usdcDeps = [
    ...fundDeps,
    ...(redeployed.has("usdc") ? ["deploy-usdc"] : []),
    ...(state.usdcStatus === "archived" ? ["restore-usdc"] : []),
  ];

  // 3. Contracts in dependency-graph order (#477). market_core deploys first
  // with placeholder treasury/resolver constructor args; the wiring steps in
  // section 4 set the real addresses afterwards.
  const order = deployOrder(manifest);
  for (const name of order) {
    const live = liveOf(state, name);
    const localHash = state.localWasmHashes[name];
    const extraDeps: string[] = [...usdcDeps];
    if (name !== "market_core" && redeployed.has("market_core")) {
      extraDeps.push("deploy-market_core");
    }
    // Anything this contract references via ${contracts.*} that is (re)deploying
    // in this run must land first.
    for (const dep of contractDeps(manifest, name)) {
      if (dep === "market_core") continue; // handled above
      if (redeployed.has(dep)) extraDeps.push(`deploy-${dep}`);
    }

    if (live.status === "archived") {
      steps.push({
        id: `restore-${name}`,
        kind: "restore",
        target: live.id ?? name,
        reason: `${name} instance entry is archived on ledger; restore before continuing`,
        dependsOn: extraDeps,
      });
      continue;
    }

    if (live.status === "absent") {
      // Optional contracts are spec-checked but never force a deploy (#477).
      if (manifest.contracts[name]?.optional) continue;
      redeployed.add(name);
      steps.push({
        id: `deploy-${name}`,
        kind: "deploy",
        target: name,
        reason: `${name} instance is absent on chain (fresh deploy or testnet reset)`,
        dependsOn: extraDeps,
        details: { wasm: manifest.contracts[name]!.wasm },
      });
      continue;
    }

    // Present on chain: check wasm hash drift
    if (localHash && live.wasmHash && localHash !== live.wasmHash) {
      redeployed.add(name);
      steps.push({
        id: `deploy-${name}`,
        kind: "deploy",
        target: name,
        reason: `${name} wasm hash changed (${live.wasmHash.slice(0, 12)} -> ${localHash.slice(0, 12)}); contracts have no in-place upgrade`,
        dependsOn: extraDeps,
        details: { previousHash: live.wasmHash, nextHash: localHash },
      });
      continue;
    }

    // Check immutable treasury risk caps on an existing treasury
    if (name === "treasury" && state.treasuryConfig) {
      const desiredMaxTrade = String(manifest.contracts.treasury!.args["max_trade"]);
      const desiredMaxMarket = String(manifest.contracts.treasury!.args["max_market"]);
      const desiredMaxDaily = String(manifest.contracts.treasury!.args["max_daily"]);

      const capMismatches: string[] = [];
      if (state.treasuryConfig.max_trade !== desiredMaxTrade) {
        capMismatches.push(`max_trade (${state.treasuryConfig.max_trade} != ${desiredMaxTrade})`);
      }
      if (state.treasuryConfig.max_market !== desiredMaxMarket) {
        capMismatches.push(`max_market (${state.treasuryConfig.max_market} != ${desiredMaxMarket})`);
      }
      if (state.treasuryConfig.max_daily !== desiredMaxDaily) {
        capMismatches.push(`max_daily (${state.treasuryConfig.max_daily} != ${desiredMaxDaily})`);
      }

      if (capMismatches.length > 0) {
        if (allowRedeploy.has("treasury")) {
          redeployed.add("treasury");
          steps.push({
            id: "deploy-treasury",
            kind: "deploy",
            target: "treasury",
            reason: `Redeploying treasury (--allow-redeploy treasury) due to cap mismatch: ${capMismatches.join(", ")}`,
            dependsOn: extraDeps,
          });
        } else {
          steps.push({
            id: "blocked-treasury-caps",
            kind: "blocked",
            target: "treasury",
            reason: `Treasury risk caps differ (${capMismatches.join(", ")}) and cannot be updated in place; re-run with --allow-redeploy treasury`,
            dependsOn: [],
          });
        }
      }
    }
  }

  // If market_core or usdc was redeployed, dependent contracts referencing them must also be redeployed
  if (redeployed.has("usdc") || redeployed.has("market_core")) {
    for (const dep of order) {
      if (dep === "market_core" || dep === "usdc") continue;
      if (!redeployed.has(dep) && liveOf(state, dep).status === "present") {
        const refsMc = contractDeps(manifest, dep).has("market_core");
        const refsUsdc = collectRefsDeep(manifest.contracts[dep]?.args).includes("${contracts.usdc}");
        if (!refsMc && !refsUsdc) continue;
        redeployed.add(dep);
        steps.push({
          id: `deploy-${dep}`,
          kind: "deploy",
          target: dep,
          reason: `Upstream dependency redeployed (${redeployed.has("usdc") ? "usdc" : "market_core"}); redeploying ${dep} to point at new contract IDs`,
          dependsOn: [
            ...(redeployed.has("usdc") ? ["deploy-usdc"] : []),
            ...(redeployed.has("market_core") ? ["deploy-market_core"] : []),
          ],
        });
      }
    }
  }

  // Contract ids come from live state only; contracts being (re)deployed have
  // no id yet, so refs to them stay unresolved here and the executor resolves
  // them against the record at execution time.
  const refCtx = {
    deployer: state.deployerAddress,
    agent: state.agentAddress,
    usdc: state.usdcId,
    contracts: Object.fromEntries(
      order.map((n) => [n, liveOf(state, n).id])
    ) as Partial<Record<ContractName, string | undefined>>,
  };

  const timelockAddr = resolveRef("${contracts.timelock}", refCtx);
  const handoverOn = manifest.admin?.handover === true;

  // 4. Wiring checks: market_core -> resolver and market_core -> treasury.
  // Once market_core's admin is the timelock, the deployer can no longer call
  // set_resolver/set_treasury directly; the calls go through timelock.schedule
  // instead (#477).
  const desiredResolver = resolveRef(manifest.wiring.market_core.resolver, refCtx);
  const desiredTreasury = resolveRef(manifest.wiring.market_core.treasury, refCtx);
  const mcAdmin = state.marketCoreConfig?.admin ?? state.admins?.market_core?.admin;
  const mcAdminIsTimelock =
    handoverOn &&
    !redeployed.has("market_core") &&
    mcAdmin !== undefined &&
    mcAdmin === timelockAddr;
  const mcAdminDrifted =
    !redeployed.has("market_core") &&
    state.marketCoreConfig !== undefined &&
    state.marketCoreConfig.admin !== state.deployerAddress &&
    !mcAdminIsTimelock;

  const wiringViaTimelock = mcAdminIsTimelock;

  /**
   * Emits the timelock schedule/execute pipeline for one market_core wiring
   * change (#477). Wiring is a two-step admin handshake on market_core —
   * `propose_<peer>` then `accept_<peer>` — and once the admin is the
   * timelock both calls must be scheduled ops. Each op is tracked under
   * `record.handover["wiring:<fn>"]`; `accept_*` only executes after the
   * `propose_*` op is marked done, and a single `manual` wait step is
   * emitted for the earliest outstanding op.
   */
  const emitTimelockWiring = (
    which: "resolver" | "treasury",
    peerArg: string,
    deployDeps: string[]
  ) => {
    const peerKey = which === "resolver" ? "resolver" : "treasury";
    const ops = [
      {
        key: `wiring:propose_${which}`,
        fn: `propose_${which}`,
        args: { [peerKey]: peerArg },
      },
      { key: `wiring:accept_${which}`, fn: `accept_${which}`, args: {} },
    ];
    let waitEmitted = false;
    for (let i = 0; i < ops.length; i += 1) {
      const op = ops[i]!;
      const rec = state.handover?.[op.key];
      const prevKey = i > 0 ? ops[i - 1]!.key : undefined;
      const prevDone = prevKey === undefined || state.handover?.[prevKey]?.done === true;
      const mcRef = refCtx.contracts.market_core ?? "${contracts.market_core}";

      if (!rec) {
        steps.push({
          id: `schedule-${op.key}`,
          kind: "invoke",
          target: "timelock",
          reason: `Schedule timelock ${op.fn} on market_core (${which} -> ${peerArg}); admin is the timelock`,
          dependsOn: deployDeps,
          details: {
            method: "timelock_schedule",
            wiringKey: op.key,
            contract: mcRef,
            fn: op.fn,
            args: op.args,
          },
        });
        continue;
      }
      if (rec.done) continue;
      if (state.nowUnix !== undefined && state.nowUnix >= rec.eta && prevDone) {
        steps.push({
          id: `execute-${op.key}`,
          kind: "invoke",
          target: "timelock",
          reason: `Execute timelock op ${rec.opId} (${op.fn} on market_core); eta passed`,
          dependsOn: [],
          details: { method: "timelock_execute", opId: rec.opId, wiringKey: op.key },
        });
      } else if (!waitEmitted) {
        waitEmitted = true;
        steps.push({
          id: `manual-wiring-${op.key}`,
          kind: "manual",
          target: "market_core",
          reason: `Waiting for timelock op ${rec.opId} (${op.fn}); eta ${new Date(rec.eta * 1000).toISOString()}. Re-run apply after the delay.`,
          dependsOn: [],
          details: { opId: rec.opId, eta: rec.eta },
        });
      }
    }
  };

  const resolverNeedsWiring =
    redeployed.has("market_core") ||
    redeployed.has("resolver") ||
    (state.marketCoreConfig !== undefined && state.marketCoreConfig.resolver !== desiredResolver);

  if (resolverNeedsWiring) {
    if (mcAdminDrifted) {
      steps.push({
        id: "blocked-set-resolver-admin",
        kind: "blocked",
        target: "market_core",
        reason: `market_core resolver drift detected, but on-chain admin (${state.marketCoreConfig!.admin}) is neither deployer (${state.deployerAddress}) nor the timelock`,
        dependsOn: [],
      });
    } else if (wiringViaTimelock) {
      emitTimelockWiring("resolver", desiredResolver, [
        ...(redeployed.has("market_core") ? ["deploy-market_core"] : []),
        ...(redeployed.has("resolver") ? ["deploy-resolver"] : []),
        ...(redeployed.has("timelock") ? ["deploy-timelock"] : []),
      ]);
    } else {
      steps.push({
        id: "set-resolver",
        kind: "invoke",
        target: "market_core",
        reason: redeployed.has("market_core") || redeployed.has("resolver")
          ? "Wire newly deployed market_core <-> resolver"
          : `market_core.resolver drifted (${state.marketCoreConfig?.resolver ?? "unset"} -> ${desiredResolver})`,
        dependsOn: [
          ...(redeployed.has("market_core") ? ["deploy-market_core"] : []),
          ...(redeployed.has("resolver") ? ["deploy-resolver"] : []),
        ],
        details: { method: "set_resolver", targetAddress: desiredResolver },
      });
    }
  }

  const treasuryNeedsWiring =
    redeployed.has("market_core") ||
    redeployed.has("treasury") ||
    (state.marketCoreConfig !== undefined && state.marketCoreConfig.treasury !== desiredTreasury);

  if (treasuryNeedsWiring) {
    if (mcAdminDrifted) {
      steps.push({
        id: "blocked-set-treasury-admin",
        kind: "blocked",
        target: "market_core",
        reason: `market_core treasury drift detected, but on-chain admin (${state.marketCoreConfig!.admin}) is neither deployer (${state.deployerAddress}) nor the timelock`,
        dependsOn: [],
      });
    } else if (wiringViaTimelock) {
      emitTimelockWiring("treasury", desiredTreasury, [
        ...(redeployed.has("market_core") ? ["deploy-market_core"] : []),
        ...(redeployed.has("treasury") ? ["deploy-treasury"] : []),
        ...(redeployed.has("timelock") ? ["deploy-timelock"] : []),
      ]);
    } else {
      steps.push({
        id: "set-treasury",
        kind: "invoke",
        target: "market_core",
        reason: redeployed.has("market_core") || redeployed.has("treasury")
          ? "Wire newly deployed market_core <-> treasury"
          : `market_core.treasury drifted (${state.marketCoreConfig?.treasury ?? "unset"} -> ${desiredTreasury})`,
        dependsOn: [
          ...(redeployed.has("market_core") ? ["deploy-market_core"] : []),
          ...(redeployed.has("treasury") ? ["deploy-treasury"] : []),
        ],
        details: { method: "set_treasury", targetAddress: desiredTreasury },
      });
    }
  }

  // 5. Admin handover to the timelock (#477). For each target whose live admin
  // is not the timelock: schedule accept_admin on the timelock first (so the
  // proposal cannot expire before execution), then propose_admin, then — once
  // eta has passed — re-propose (refreshes the TTL) and execute the op.
  if (handoverOn) {
    for (const name of HANDOVER_TARGETS) {
      if (!manifest.contracts[name]) continue;
      // Live id when present, else the `${contracts.<name>}` ref the executor
      // resolves after the deploy step lands.
      const contractAddr = refCtx.contracts[name] ?? `\${contracts.${name}}`;
      const admin = liveAdmin(state, name);
      if (admin === timelockAddr) continue;

      const deps = [
        ...(redeployed.has(name) ? [`deploy-${name}`] : []),
        ...(redeployed.has("timelock") ? ["deploy-timelock"] : []),
      ];
      const h = state.handover?.[name];
      const scheduleId = `schedule-accept-${name}`;
      const proposeId = `propose-admin-${name}`;
      const executeId = `execute-accept-${name}`;

      if (!h) {
        steps.push({
          id: scheduleId,
          kind: "invoke",
          target: "timelock",
          reason: `Schedule timelock accept_admin for ${name} (admin ${admin ?? "unknown"} -> ${timelockAddr})`,
          dependsOn: deps,
          details: { handover: name, op: "schedule", contract: contractAddr },
        });
        steps.push({
          id: proposeId,
          kind: "invoke",
          target: name,
          reason: `Propose timelock ${timelockAddr} as ${name} admin`,
          dependsOn: [scheduleId],
          details: { handover: name, op: "propose", contract: contractAddr, newAdmin: "${contracts.timelock}" },
        });
        continue;
      }

      const needPropose = !h.proposed || (state.nowUnix !== undefined && state.nowUnix >= h.eta);
      if (needPropose) {
        steps.push({
          id: proposeId,
          kind: "invoke",
          target: name,
          reason: `Propose timelock ${timelockAddr} as ${name} admin${h.proposed ? " (refresh before execute)" : ""}`,
          dependsOn: [],
          details: { handover: name, op: "propose", contract: contractAddr, newAdmin: "${contracts.timelock}" },
        });
      }
      if (state.nowUnix !== undefined && state.nowUnix >= h.eta) {
        steps.push({
          id: executeId,
          kind: "invoke",
          target: "timelock",
          reason: `Execute timelock op ${h.opId} (accept_admin on ${name}); eta ${new Date(h.eta * 1000).toISOString()} has passed`,
          dependsOn: needPropose ? [proposeId] : [],
          details: { handover: name, op: "execute", opId: h.opId, contract: contractAddr },
        });
      } else {
        steps.push({
          id: `manual-handover-${name}`,
          kind: "manual",
          target: name,
          reason: `Waiting for timelock op ${h.opId} on ${name}; eta ${new Date(h.eta * 1000).toISOString()}. Re-run apply after the delay.`,
          dependsOn: needPropose ? [proposeId] : [],
          details: { handover: name, opId: h.opId, eta: h.eta },
        });
      }
    }

    // The treasury has no admin handover entrypoint on this build (#500).
    if (manifest.contracts.treasury) {
      steps.push({
        id: "manual-handover-treasury",
        kind: "manual",
        target: "treasury",
        reason: "treasury exposes no admin handover entrypoint on this build; admin rotation is tracked in #500",
        dependsOn: [],
      });
    }
  }

  // 6. Agent registrations in reasoning_registry
  for (const agentRef of manifest.registry.agents) {
    const agentAddr = resolveRef(agentRef, refCtx);
    const isRegistered =
      !redeployed.has("reasoning_registry") && Boolean(state.registeredAgents[agentAddr]);
    if (!isRegistered) {
      steps.push({
        id: `register-agent-${agentAddr.slice(0, 8) || "primary"}`,
        kind: "register",
        target: "reasoning_registry",
        reason: `Agent ${agentAddr || agentRef} is not registered in reasoning_registry`,
        dependsOn: redeployed.has("reasoning_registry") ? ["deploy-reasoning_registry"] : [],
        details: { method: "register_agent", agent: agentAddr },
      });
    }
  }

  // 7. Treasury funding check
  const minBalance = BigInt(manifest.funding.treasury_min_balance);
  const currentBalance = redeployed.has("treasury") || redeployed.has("usdc")
    ? 0n
    : BigInt(state.treasuryBalance ?? "0");

  if (currentBalance < minBalance) {
    const deficit = minBalance - currentBalance;
    if (manifest.collateral.kind === "self-issued") {
      steps.push({
        id: "fund-treasury",
        kind: "mint",
        target: "treasury",
        reason: `Treasury balance (${currentBalance}) is below minimum (${minBalance}); top up by ${deficit} stroops`,
        dependsOn: [
          ...(redeployed.has("usdc") ? ["deploy-usdc"] : []),
          ...(redeployed.has("treasury") ? ["deploy-treasury"] : []),
        ],
        details: { amount: deficit.toString() },
      });
    } else {
      steps.push({
        id: "manual-fund-treasury",
        kind: "manual",
        target: "treasury",
        reason: `Treasury balance (${currentBalance}) is below minimum (${minBalance}); manual funding of ${deficit} stroops required for existing collateral`,
        dependsOn: [],
        details: { amount: deficit.toString() },
      });
    }
  }

  const blocked = argsBlocked || steps.some((s) => s.kind === "blocked");
  const exitCode: 0 | 1 | 2 = blocked ? 1 : steps.length === 0 ? 0 : 2;
  return { steps, blocked, exitCode };
}

/** `${contracts.*}` deps of one contract's constructor args. */
function contractDeps(manifest: DeploymentManifest, name: ContractName): Set<ContractName> {
  const out = new Set<ContractName>();
  const args = manifest.contracts[name]?.args ?? {};
  for (const v of Object.values(args)) {
    for (const ref of collectRefs(v as ArgValue)) {
      const m = /^\$\{contracts\.([a-z_]+)\}$/.exec(ref);
      if (m) out.add(m[1] as ContractName);
    }
  }
  return out;
}

function collectRefsDeep(args: Record<string, ArgValue> | undefined): string[] {
  const out: string[] = [];
  for (const v of Object.values(args ?? {})) collectRefs(v, out);
  return out;
}

export function formatPlanDiff(plan: DeploymentPlan): string {
  if (plan.steps.length === 0) {
    return "No changes required. Live testnet state matches manifest.";
  }
  const lines = ["Deployment plan:"];
  for (const step of plan.steps) {
    const prefix =
      step.kind === "blocked"
        ? "!"
        : step.kind === "deploy" || step.kind === "mint" || step.kind === "register"
          ? "+"
          : "~";
    const deps = step.dependsOn.length > 0 ? ` (after: ${step.dependsOn.join(", ")})` : "";
    lines.push(`  ${prefix} [${step.kind}] ${step.id} (${step.target})${deps}: ${step.reason}`);
  }
  return lines.join("\n");
}
