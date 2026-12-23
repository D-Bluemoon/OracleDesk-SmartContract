#!/usr/bin/env -S npx tsx
/**
 * agentd: runs the maker and trader tasks continuously in one supervised
 * process (see docs/agent-runtime.md).
 *
 *   npm run agentd -- [--once] [--tasks maker,trader] [--config agentd.json]
 *   npm run agentd -- kill --reason operator
 *   npm run agentd -- rearm --operator alice
 *   npm run agentd -- traces [--requeue <key>]
 *
 * --once     run each enabled task exactly once and exit (the old CLIs)
 * --tasks    comma-separated subset of: maker, trader, guard, watcher, availability, arbitrage
 *            (default maker,trader,guard; the watcher needs WATCHER_ENABLED=1 and
 *            WATCHER_SECRET_KEY, the availability task needs its own AVAIL_REPORTER_SECRET)
 * --config   JSON object of env-style overrides, e.g. {"TRADER_INTERVAL_MS": "30000"}
 * kill       write the persistent kill marker and signal the daemon's PID
 * rearm      remove the marker after operator approval
 * traces     list dead/rejected pending traces; --requeue <key> returns one to pending
 *
 * Exit codes: 0 clean stop, 1 task failure (--once) / circuit open / lease
 * lost / shutdown with submissions in flight, 2 bad configuration, 3 killed,
 * 75 lease held by another live instance (EX_TEMPFAIL), 130 forced by a second
 * SIGINT.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { redactString } from "../core/redact.js";
import type { TraceStore } from "../core/trace.js";
import { ConfigError, EXIT_CONFIG, EXIT_KILLED, EXIT_TEMPFAIL, intEnv, parseAgentMode } from "../runtime/config.js";
import {
  KILL_CODES,
  KilledError,
  KillSwitch,
  killFilePath,
  readLeasePid,
  startOnchainHalt,
  type KillCode,
  type KillReason,
} from "../runtime/kill-switch.js";
import { LeaseHeldError, MultiLease, leaseName, type Lease } from "../runtime/lease.js";
import { externalControlSource, type AgentControlScope, type BackendControlSource } from "../runtime/external-controls.js";
import { jsonLogger, type Logger } from "../runtime/log.js";
import { Runtime, type Task } from "../runtime/runtime.js";
import type { StateStore } from "../runtime/state.js";
import { arbitrageTask } from "../runtime/tasks/arbitrage.js";
import { availabilityTask } from "../runtime/tasks/availability.js";
import { guardTask } from "../runtime/tasks/guard.js";
import { makerTask } from "../runtime/tasks/maker.js";
import { traderTask } from "../runtime/tasks/trader.js";
import { inventoryTask } from "../runtime/tasks/inventory.js";
import type { StellarAdapter } from "../stellar/adapter.js";
import { FeeBudget } from "../stellar/fee-budget.js";
import { TransactionJournal } from "../stellar/journal.js";
import { reconcileJournal } from "../stellar/reconcile.js";
import { watcherTask } from "../runtime/tasks/watcher.js";
import { ensureTraceChainReady, TraceChainConfigError } from "../runtime/tasks/trace-chain.js";
import { loadAgentConfig, DeploymentsSchema } from "../core/config.js";
import { TRACES, type PendingTrace } from "../runtime/tasks/traces.js";
import {
  availabilityDeps,
  buildAdapter,
  buildReporterAdapter,
  createLease,
  createStateStore,
  inventoryDeps,
  makerDeps,
  runtimeOptions,
  sharedTraceStore,
  traceChainFor,
  traderDeps,
  traderRiskCheck,
  watcherDeps,
} from "../runtime/wiring.js";

export interface AgentdArgs {
  once: boolean;
  tasks: string[];
  tasksExplicit: boolean;
  command?: "kill" | "rearm" | "traces";
  reason?: KillCode;
  detail?: string;
  operator?: string;
  requeue?: string;
  signal: boolean;
  config?: string;
}

function parseKillCode(value: string | undefined): KillCode {
  const code = (value ?? "").trim();
  if (!(code in KILL_CODES)) throw new ConfigError(`unknown kill reason ${code} (known: ${Object.keys(KILL_CODES).join(", ")})`);
  return code as KillCode;
}

export function parseArgs(argv: string[]): AgentdArgs {
  const args: AgentdArgs = { once: false, tasks: ["maker", "trader", "inventory"], tasksExplicit: false, signal: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--once") args.once = true;
    else if (a === "--tasks") {
      args.tasks = (argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      args.tasksExplicit = true;
    } else if (a === "--config") args.config = argv[++i];
    else if (a === "--reason") args.reason = parseKillCode(argv[++i]);
    else if (a === "--detail") args.detail = argv[++i];
    else if (a === "--operator") args.operator = argv[++i];
    else if (a === "--requeue") args.requeue = argv[++i];
    else if (a === "--no-signal") args.signal = false;
    else if (!args.command && (a === "kill" || a === "rearm" || a === "traces")) args.command = a;
    else throw new ConfigError(`unknown argument ${a}`);
  }
  if (args.tasks.length === 0) throw new ConfigError("--tasks needs at least one task");
  if (args.command === "kill") {
    args.reason ??= "operator";
    args.detail ??= "operator command";
  }
  if (args.command === "rearm" && !args.operator) throw new ConfigError("rearm requires --operator");
  if (args.requeue !== undefined && args.command !== "traces") throw new ConfigError("--requeue is only valid with the traces command");
  return args;
}

const AGENTS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = join(AGENTS_ROOT, "..");

/**
 * #482: `agentd traces [--requeue <key>]`. Pending traces live in the state
 * store scoped by the treasury contract id, so the scope is recovered from
 * the deployment record without loading a full agent config (no network
 * probes). Lists dead and rejected traces; --requeue resets one to pending.
 */
async function tracesCommand(
  env: NodeJS.ProcessEnv,
  mode: ReturnType<typeof parseAgentMode>,
  requeue: string | undefined,
  log: Logger,
): Promise<number> {
  const network = env.STELLAR_NETWORK ?? "testnet";
  const deploymentsFile = env.DEPLOYMENTS_FILE ?? env.DEPLOYMENTS_PATH ?? join(REPO_ROOT, "deployments", `${network}.json`);
  let treasury: string | undefined;
  try {
    const parsed = DeploymentsSchema.safeParse(JSON.parse(readFileSync(deploymentsFile, "utf8")));
    if (parsed.success) treasury = parsed.data.contracts.treasury;
  } catch {
    // handled below
  }
  if (!treasury) {
    log.error("TRACES_NO_SCOPE", { deploymentsFile });
    return EXIT_CONFIG;
  }
  const state = await createStateStore(mode, env, treasury);
  if (requeue !== undefined) {
    const t = state.get<PendingTrace>(TRACES, requeue);
    if (!t) {
      log.error("TRACES_REQUEUE_MISSING", { key: requeue });
      return 1;
    }
    state.set<PendingTrace>(TRACES, requeue, {
      ...t,
      status: "pending",
      attempts: 0,
      rejection: undefined,
      nextAttemptAt: undefined,
      lastError: undefined,
      maybeLanded: undefined,
    });
    await state.flush();
    log.info("TRACES_REQUEUED", { key: requeue });
    return 0;
  }
  const stuck = state.entries<PendingTrace>(TRACES).filter(([, t]) => t.status === "dead" || t.status === "rejected");
  if (stuck.length === 0) {
    log.info("TRACES_NONE", {});
    return 0;
  }
  for (const [key, t] of stuck) {
    log.info("TRACES_STUCK", {
      key,
      status: t.status,
      action: t.action,
      marketId: t.marketId.toString(),
      attempts: t.attempts,
      rejection: t.rejection,
      lastError: t.lastError,
    });
  }
  return 0;
}

export interface AgentdOverrides {
  /** Task factories by name (tests inject fakes; default: maker, trader, guard). */
  taskFactories?: Record<string, TaskFactory>;
  state?: StateStore;
  lease?: Lease;
  log?: Logger;
  /** Installs SIGINT/SIGTERM handlers (default true outside --once). */
  handleSignals?: boolean;
}

type TaskFactory = (env: NodeJS.ProcessEnv) => Task | Promise<Task>;

/** Each real task validates its own role's config (core/config.ts), including
 * the network probes and mainnet interlock; `scope` records the treasury the
 * state store is keyed by. */
type SendGuard = { check?: () => void | Promise<void> };

interface RuntimeScope {
  treasury?: string;
  adapter?: StellarAdapter;
  state?: StateStore;
  journal?: TransactionJournal;
  feeBudget?: FeeBudget;
  networkPassphrase?: string;
  traceStore?: TraceStore;
  /** #487: every agent address a task signs as (lease keys). */
  agentAddresses?: Set<string>;
  /** #487: Backend agent_controls scopes this runtime answers for. */
  controlScopes?: Set<AgentControlScope>;
  /** #487: unguarded adapter for the on-chain halt path (must fire even while paused/killed). */
  haltAdapter?: StellarAdapter;
}

function defaultFactories(
  scope: RuntimeScope,
  sendGuard: SendGuard,
): Record<string, TaskFactory> {
  /** One store for the whole process: every published CID is one this task can re-pin. */
  const storeFor = (cfg: Awaited<ReturnType<typeof loadAgentConfig>>): TraceStore =>
    (scope.traceStore ??= sharedTraceStore(cfg, undefined));
  const sharedResources = async (cfg: Awaited<ReturnType<typeof loadAgentConfig>>) => {
    if (cfg.mode !== "live") return { state: undefined, journal: undefined, feeBudget: undefined };
    scope.networkPassphrase ??= cfg.networkPassphrase;
    scope.state ??= await createStateStore(cfg.mode, cfg.env, cfg.deployments.contracts.treasury);
    scope.journal ??= new TransactionJournal(
      cfg.env.AGENT_JOURNAL_PATH || join(dirname(cfg.env.AGENT_STATE_PATH || "./.agent-state/state.json"), "journal.jsonl"),
    );
    await scope.journal.open();
    scope.feeBudget ??= new FeeBudget(scope.state, cfg.fee.maxDailyFees, () => Math.floor(Date.now() / 1000));
    scope.feeBudget.prune();
    return { state: scope.state, journal: scope.journal, feeBudget: scope.feeBudget };
  };
  /**
   * #349: before a live task publishes, legacy mode must not face an agent
   * that already chains, and chained mode needs a signer bound on-chain.
   * Checked once per agent address.
   */
  const checkedChains = new Set<string>();
  const traceChainReady = async (cfg: Awaited<ReturnType<typeof loadAgentConfig>>, adapter: StellarAdapter): Promise<void> => {
    if (cfg.mode !== "live" || checkedChains.has(adapter.agent)) return;
    try {
      await ensureTraceChainReady(adapter, traceChainFor(cfg), jsonLogger());
    } catch (err) {
      if (err instanceof TraceChainConfigError) throw new ConfigError(err.message);
      throw err;
    }
    checkedChains.add(adapter.agent);
  };
  /**
   * #487: record the signing agent address (per-address lease key), the
   * Backend control scope it answers for, and — for treasury agents — an
   * unguarded adapter the on-chain halt can use while sends are paused.
   */
  const claimAgent = (
    cfg: Awaited<ReturnType<typeof loadAgentConfig>>,
    control: AgentControlScope,
    halt = true,
  ): void => {
    (scope.agentAddresses ??= new Set()).add(cfg.agentAddress);
    (scope.controlScopes ??= new Set()).add(control);
    if (halt) scope.haltAdapter ??= buildAdapter(cfg);
  };
  // #479: every agentd adapter must send inside a Runtime.submit scope;
  // the halt adapter stays unscoped because it runs while sends are paused.
  const scoped = { requireSubmitScope: true } as const;
  const lane = (t: Task, agentAddress: string): Task => ({ ...t, sourceAccount: agentAddress });
  return {
    maker: async (env) => {
      const cfg = await loadAgentConfig({ role: "maker", env, argv: [] });
      const resources = await sharedResources(cfg);
      scope.treasury = cfg.deployments.contracts.treasury;
      const adapter = buildAdapter(cfg, sendGuard, { ...scoped, ...resources });
      scope.adapter ??= adapter;
      claimAgent(cfg, "MARKET_MAKER");
      await traceChainReady(cfg, adapter);
      return lane(makerTask(makerDeps(cfg, adapter, cfg.deployments, storeFor(cfg)), {
        intervalMs: intEnv(env, "MAKER_INTERVAL_MS", 5 * 60_000),
        jitterMs: intEnv(env, "MAKER_JITTER_MS", 15_000),
      }), cfg.agentAddress);
    },
    trader: async (env) => {
      const cfg = await loadAgentConfig({ role: "trader", env, argv: [] });
      const resources = await sharedResources(cfg);
      scope.treasury = cfg.deployments.contracts.treasury;
      const adapter = buildAdapter(cfg, sendGuard, { ...scoped, ...resources });
      scope.adapter ??= adapter;
      claimAgent(cfg, "TRADER");
      await traceChainReady(cfg, adapter);
      return lane(traderTask(traderDeps(cfg, adapter, cfg.deployments, () => Math.floor(Date.now() / 1000), undefined, traderRiskCheck(adapter), storeFor(cfg)), {
        intervalMs: intEnv(env, "TRADER_INTERVAL_MS", 60_000),
        jitterMs: intEnv(env, "TRADER_JITTER_MS", 5_000),
      }), cfg.agentAddress);
    },
    inventory: async (env) => {
      const cfg = await loadAgentConfig({ role: "trader", env, argv: [] });
      const resources = await sharedResources(cfg);
      scope.treasury = cfg.deployments.contracts.treasury;
      const adapter = buildAdapter(cfg, sendGuard, { ...scoped, ...resources });
      scope.adapter ??= adapter;
      claimAgent(cfg, "TRADER");
      await traceChainReady(cfg, adapter);
      return lane(inventoryTask(inventoryDeps(cfg, adapter, cfg.deployments), {
        intervalMs: intEnv(env, "INVENTORY_INTERVAL_MS", 60_000),
        jitterMs: intEnv(env, "INVENTORY_JITTER_MS", 5_000),
      }), cfg.agentAddress);
    },
    // The proposal watcher (#275): a dedicated key, off unless WATCHER_ENABLED.
    watcher: async (env) => {
      const cfg = await loadAgentConfig({ role: "watcher", env, argv: [] });
      const resources = await sharedResources(cfg);
      if (!cfg.watcher.enabled) throw new ConfigError("the watcher task needs WATCHER_ENABLED=1");
      scope.treasury ??= cfg.deployments.contracts.treasury;
      const adapter = buildAdapter(cfg, undefined, { ...scoped, ...resources });
      claimAgent(cfg, "ALL", false);
      await traceChainReady(cfg, adapter);
      return lane(await watcherTask(watcherDeps(cfg, adapter, storeFor(cfg)), { intervalMs: cfg.watcher.intervalMs, jitterMs: 1_000 }), cfg.agentAddress);
    },
    // Trace availability (#325): off unless explicitly named in --tasks.
    availability: async (env) => {
      const cfg = await loadAgentConfig({ role: "trader", env, argv: [] });
      scope.treasury ??= cfg.deployments.contracts.treasury;
      const adapter = buildReporterAdapter(cfg, env, sendGuard, scoped);
      claimAgent(cfg, "TRADER");
      const store = storeFor(cfg);
      return lane(availabilityTask(availabilityDeps(adapter, store, env), {
        intervalMs: intEnv(env, "AVAIL_INTERVAL_MS", 15 * 60_000, 1),
        jitterMs: intEnv(env, "AVAIL_JITTER_MS", 5_000),
      }), adapter.agent ?? cfg.agentAddress);
    },
    // Cross-market arbitrage (#108/#368): registered, off unless ARB_ENABLED=1.
    arbitrage: async (env) => {
      const cfg = await loadAgentConfig({ role: "trader", env, argv: [] });
      const resources = await sharedResources(cfg);
      if (!cfg.arb.enabled) throw new ConfigError("the arbitrage task needs ARB_ENABLED=1");
      scope.treasury ??= cfg.deployments.contracts.treasury;
      const adapter = buildAdapter(cfg, sendGuard, { ...scoped, ...resources });
      claimAgent(cfg, "TRADER");
      return lane(arbitrageTask({ adapter, cfg: cfg.arb, traceStore: storeFor(cfg), nowSecs: () => Math.floor(Date.now() / 1000) }, {
        intervalMs: intEnv(env, "ARB_INTERVAL_MS", 60_000),
      }), cfg.agentAddress);
    },
    guard: async (env) => {
      const cfg = await loadAgentConfig({ role: "trader", env, argv: [] });
      const resources = await sharedResources(cfg);
      scope.treasury = cfg.deployments.contracts.treasury;
      const adapter = buildAdapter(cfg, sendGuard, { ...scoped, ...resources });
      scope.adapter ??= adapter;
      claimAgent(cfg, "TRADER");
      return lane(guardTask({ adapter }, { intervalMs: intEnv(env, "GUARD_INTERVAL_MS", 30_000) }), cfg.agentAddress);
    },
  };
}

/** Runs agentd and resolves with its exit code (never calls process.exit). */
export async function runAgentd(argv: string[], baseEnv: NodeJS.ProcessEnv, o: AgentdOverrides = {}): Promise<number> {
  const log = o.log ?? jsonLogger();
  let runtime!: Runtime;
  let killSwitch!: KillSwitch;
  let external: BackendControlSource | undefined;
  let args!: AgentdArgs;
  let env!: NodeJS.ProcessEnv;
  let mode!: ReturnType<typeof parseAgentMode>;
  try {
    args = parseArgs(argv);
    const overrides = args.config ? (JSON.parse(readFileSync(args.config, "utf8")) as Record<string, unknown>) : {};
    env = { ...baseEnv, ...Object.fromEntries(Object.entries(overrides).map(([k, v]) => [k, String(v)])) };
    mode = parseAgentMode(env);
    if (args.command === "traces") {
      return await tracesCommand(env, mode, args.requeue, log);
    }
    if (args.command) {
      const state = o.state ?? await createStateStore(mode, env, "agentd");
      external = externalControlSource(env, {
        scopes: ["ALL", "MARKET_MAKER", "TRADER"],
        failClosed: mode === "live",
        log,
      });
      const killSwitch = new KillSwitch({ state, file: killFilePath(env), log, external });
      try {
        if (args.command === "kill") {
          const reason: KillReason = { code: args.reason!, detail: args.detail!, at: Date.now() };
          await killSwitch.trip(reason);
          if (args.signal) {
            const pid = readLeasePid(env);
            if (pid === undefined) log.warn("KILL_SIGNAL_NO_PID");
            else {
              try {
                process.kill(pid, "SIGUSR2");
                log.info("KILL_SIGNAL_SENT", { pid });
              } catch (err) {
                log.warn("KILL_SIGNAL_FAILED", { pid, err });
              }
            }
          }
          return EXIT_KILLED;
        }
        await killSwitch.rearm(args.operator!);
        return 0;
      } finally {
        await external?.close();
        external = undefined;
      }
    }

    const real: RuntimeScope = {};
    const sendGuard: SendGuard = {};
    const factories = o.taskFactories ?? defaultFactories(real, sendGuard);
    const autoGuard = !o.taskFactories && !args.tasksExplicit && args.tasks.includes("maker") && args.tasks.includes("trader");
    const taskNames = autoGuard ? [...args.tasks, "guard"] : args.tasks;
    const tasks = await Promise.all(
      taskNames.map((name) => {
        const make = factories[name];
        if (!make) throw new ConfigError(`unknown task ${name} (known: ${Object.keys(factories).join(", ")})`);
        return make(env);
      }),
    );
    const scope = o.taskFactories ? "agentd" : real.treasury ?? "agentd";
    const state = o.state ?? real.state ?? await createStateStore(mode, env, scope);
    // #487: the Backend agent_controls pause channel, scoped to the tasks this
    // runtime actually runs. Absent AGENT_CONTROLS_PG_URL there is none.
    const controlScopes = [...(real.controlScopes ?? new Set<AgentControlScope>())];
    external = externalControlSource(env, {
      scopes: controlScopes.length > 0 ? controlScopes : ["ALL"],
      failClosed: mode === "live",
      log,
    });
    killSwitch = new KillSwitch({
      state,
      file: killFilePath(env),
      log,
      external,
      onTrip: (reason) => {
        if (runtime) runtime.kill(reason);
        if (!o.taskFactories) {
          // The halt must fire even while sends are paused or the switch is
          // already tripped, so it uses the unguarded adapter (#487).
          void startOnchainHalt({ state, log, file: killFilePath(env), adapter: () => real.haltAdapter ?? real.adapter });
        }
      },
    });
    sendGuard.check = async () => {
      const reason = await killSwitch.check();
      if (reason) throw new KilledError(reason);
    };
    // #487: one lease per agent address this process signs as, acquired in
    // sorted order under a single onLost. Custom task factories keep the
    // legacy single lease.
    const agentAddresses = [...(real.agentAddresses ?? new Set<string>())].sort();
    let lease = o.lease;
    let leaseNames: string[] = [];
    if (!lease) {
      // An explicit AGENT_LEASE_PATH is a single shared lock by definition;
      // per-address leases only apply to the default paths.
      if (agentAddresses.length > 1 && !env.AGENT_LEASE_PATH) {
        const members = agentAddresses.map((address) => ({ name: leaseName(address), lease: createLease(env, address) }));
        lease = new MultiLease(members);
        leaseNames = members.map((m) => m.name);
      } else {
        const address = agentAddresses[0];
        lease = createLease(env, address);
        leaseNames = address ? [leaseName(address)] : ["agent"];
      }
    }
    runtime = new Runtime({
      tasks,
      state,
      lease,
      killSwitch,
      log,
      ...runtimeOptions(env),
      onStart: async () => {
        if (!real.journal || !real.adapter || !real.networkPassphrase) return;
        const report = await reconcileJournal(real.journal, real.adapter.rpcServer(), {
          networkPassphrase: real.networkPassphrase,
          nowUnix: () => Math.floor(Date.now() / 1000),
        });
        for (const outcome of report) {
          log.info("JOURNAL_RECONCILED", {
            id: outcome.id,
            result: outcome.result,
            ...(outcome.hash ? { hash: outcome.hash } : {}),
            ...(outcome.feeCharged !== undefined ? { feeCharged: outcome.feeCharged } : {}),
          });
          if (outcome.result === "confirmed" || outcome.result === "failed") {
            if (outcome.feeCharged !== undefined) real.feeBudget?.settle(outcome.id, outcome.feeCharged);
            else real.feeBudget?.release(outcome.id);
          } else if (outcome.result === "expired") {
            real.feeBudget?.release(outcome.id);
          }
        }
        const unresolved = report.filter((item) => item.result === "unresolved");
        for (const outcome of unresolved) log.error("JOURNAL_UNRESOLVED", {
          id: outcome.id,
          result: outcome.result,
          ...(outcome.hash ? { hash: outcome.hash } : {}),
        });
        await real.journal.compact({
          keepDays: intEnv(env, "AGENT_JOURNAL_RETENTION_DAYS", 7, 0),
          unresolvedIds: new Set(unresolved.map((item) => item.id)),
        });
        if (unresolved.length > 0 && env.AGENT_JOURNAL_FORCE !== "1" && env.AGENT_JOURNAL_FORCE !== "true") {
          throw new Error(`unresolved journal entries: ${unresolved.map((item) => item.id).join(", ")}`);
        }
      },
    });
    log.info("AGENT_OWNERSHIP", {
      mode: env.AGENT_OWNERSHIP ?? "exclusive",
      agents: agentAddresses,
      leases: o.lease ? ["injected"] : leaseNames,
      controls: external ? "backend" : "none",
      controlScopes: external ? controlScopes : [],
    });
    log.info("AGENTD_CONFIG", { mode, once: args.once, tasks: taskNames });
  } catch (err) {
    log.error("AGENTD_BAD_CONFIG", { err });
    return EXIT_CONFIG;
  }

  let cleanup: (() => void) | undefined;
  try {
    if (args.once) {
      await runtime.runOnce();
      return runtime.exitCode;
    }
    if (o.handleSignals !== false) {
      cleanup = installSignalHandlers(runtime, log, killSwitch, env);
    }
    await runtime.start();
    return runtime.exitCode;
  } catch (err) {
    if (err instanceof LeaseHeldError) {
      log.error("LEASE_HELD", { holder: err.holder });
      return EXIT_TEMPFAIL;
    }
    log.error("AGENTD_FAILED", { err });
    return 1;
  } finally {
    cleanup?.();
    await external?.close();
  }
}

function installSignalHandlers(runtime: Runtime, log: Logger, killSwitch: KillSwitch, env: NodeJS.ProcessEnv): () => void {
  let interrupts = 0;
  const onSignal = (signal: NodeJS.Signals) => {
    if (signal === "SIGINT" && ++interrupts > 1) {
      log.error("FORCED_EXIT", { signal, inFlight: runtime.inFlightCount });
      process.exit(130);
    }
    log.info("SIGNAL", { signal });
    void runtime.stop(signal);
  };
  const onKill = () => {
    log.info("KILL_SIGNAL", { file: killFilePath(env) });
    void killSwitch.check();
  };
  const poll = setInterval(() => void killSwitch.check(), 1_000);
  poll.unref();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGUSR2", onKill);
  return () => clearInterval(poll);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runAgentd(process.argv.slice(2), process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(redactString(err instanceof Error ? err.message : String(err)));
      process.exitCode = 1;
    },
  );
}
