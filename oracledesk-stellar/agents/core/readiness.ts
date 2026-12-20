/**
 * Mainnet readiness gate (draft of #484).
 *
 * The mainnet interlock checks intent and network identity; this module is
 * the second gate that inspects the *objects* a live agent actually runs
 * with — lease, state store, journal, fee policy, signer, kill switch,
 * risk fail-closed behaviour — and refuses a live mainnet start when a
 * required subsystem is missing.
 *
 * This tree predates the runtime wiring the full issue describes
 * (runtime/wiring.ts, StellarAdapter.safetyProfile, bin/agentd.ts), so this
 * module ships the evaluator and requirement table only; wiring it into the
 * daemon entrypoint is the remaining work once that runtime lands.
 */

export type Requirement =
  | "lease"
  | "persistent_state"
  | "journal"
  | "fee_policy"
  | "no_raw_secret"
  | "kill_switch_writable"
  | "risk_fail_closed"
  | "due_diligence_verifier";

export type LeaseKind = "none" | "file" | "pg";
export type StateStoreKind = "memory" | "file";
export type SignerKind = "none" | "secret" | "custom";
export type DueDiligenceKind = "unavailable" | "configured";

export interface AdapterSafetyProfile {
  mode: "dry-run" | "live";
  signer: SignerKind;
  journal: boolean;
  feePolicy: boolean;
  feePayerDistinct: boolean;
  persistentRestoreBudget: boolean;
  submitScopeEnforced: boolean;
}

export interface ReadinessReport {
  network: "testnet" | "mainnet" | string;
  mode: "dry-run" | "live";
  lease: LeaseKind;
  stateStore: StateStoreKind;
  killFileWritable: boolean;
  adapters: Record<string, AdapterSafetyProfile>;
  riskFailClosed: boolean;
  dueDiligence: DueDiligenceKind;
}

export interface UnmetRequirement {
  task: string;
  requirement: Requirement;
  detail: string;
}

/** Per-role requirements: a watcher-only or availability-only deployment is
 * not forced to configure trading subsystems. */
export const ROLE_REQUIREMENTS: Record<string, Requirement[]> = {
  maker: [
    "lease",
    "persistent_state",
    "journal",
    "fee_policy",
    "no_raw_secret",
    "kill_switch_writable",
    "due_diligence_verifier",
  ],
  trader: [
    "lease",
    "persistent_state",
    "journal",
    "fee_policy",
    "no_raw_secret",
    "kill_switch_writable",
    "risk_fail_closed",
    "due_diligence_verifier",
  ],
  inventory: [
    "lease",
    "persistent_state",
    "journal",
    "fee_policy",
    "no_raw_secret",
    "kill_switch_writable",
    "risk_fail_closed",
  ],
  guard: ["lease", "journal", "kill_switch_writable"],
  watcher: ["persistent_state", "journal", "fee_policy", "no_raw_secret"],
  availability: ["persistent_state", "journal"],
};

/** Requirements that may never be waived — a waived lease or journal is the
 * exact failure mode the gate exists to prevent. */
const NON_WAIVABLE: ReadonlySet<Requirement> = new Set([
  "lease",
  "journal",
  "kill_switch_writable",
]);

export class ReadinessError extends Error {
  constructor(readonly unmet: UnmetRequirement[]) {
    super(
      `live readiness refused: ${unmet
        .map((u) => `${u.task}:${u.requirement}`)
        .join(", ")}`,
    );
    this.name = "ReadinessError";
  }
}

export interface Waiver {
  task: string;
  requirement: Requirement;
}

const REQUIREMENT_NAMES = new Set<string>([
  "lease",
  "persistent_state",
  "journal",
  "fee_policy",
  "no_raw_secret",
  "kill_switch_writable",
  "risk_fail_closed",
  "due_diligence_verifier",
]);

/** Parses `AGENT_READINESS_WAIVE`: comma-separated `task:requirement`.
 * Wildcards and unknown requirement names are rejected entries, not
 * waivers — a malformed waiver must never silently waive anything. */
export function parseWaivers(raw: string | undefined): {
  waivers: Waiver[];
  invalid: string[];
} {
  const waivers: Waiver[] = [];
  const invalid: string[] = [];
  if (!raw) return { waivers, invalid };
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [task, requirement] = trimmed.split(":");
    if (
      !task ||
      task === "*" ||
      !requirement ||
      !REQUIREMENT_NAMES.has(requirement)
    ) {
      invalid.push(trimmed);
      continue;
    }
    waivers.push({ task, requirement: requirement as Requirement });
  }
  return { waivers, invalid };
}

function adapterUnmet(
  task: string,
  profile: AdapterSafetyProfile,
  requirements: Requirement[],
): UnmetRequirement[] {
  const out: UnmetRequirement[] = [];
  const push = (requirement: Requirement, detail: string) =>
    out.push({ task, requirement, detail });

  if (requirements.includes("journal") && !profile.journal)
    push("journal", "adapter built without a transaction journal");
  if (requirements.includes("fee_policy") && !profile.feePolicy)
    push("fee_policy", "adapter built without a fee policy");
  if (
    requirements.includes("no_raw_secret") &&
    (profile.signer === "secret" || profile.signer === "none")
  )
    push(
      "no_raw_secret",
      profile.signer === "secret"
        ? "agent signs with a raw secret key"
        : "adapter has no signer",
    );
  return out;
}

/**
 * Evaluates a collected readiness report against the enabled roles.
 * `dry-run` always returns an empty unmet list. On testnet live the unmet
 * items are returned for logging (READINESS_WARN); on mainnet live the
 * caller should throw `ReadinessError` — this function itself only reports.
 */
export function evaluateReadiness(
  report: ReadinessReport,
  roles: string[],
  waivers: Waiver[] = [],
): { unmet: UnmetRequirement[]; waived: Waiver[] } {
  if (report.mode === "dry-run") return { unmet: [], waived: [] };

  const unmet: UnmetRequirement[] = [];
  const waived: Waiver[] = [];
  const isWaived = (task: string, requirement: Requirement) =>
    waivers.some((w) => w.task === task && w.requirement === requirement);

  for (const role of roles) {
    const requirements = ROLE_REQUIREMENTS[role] ?? [];
    const task = role;

    if (requirements.includes("lease") && report.lease === "none") {
      unmet.push({
        task,
        requirement: "lease",
        detail: "AGENT_LEASE=none: no mutual exclusion between instances",
      });
    }
    if (
      requirements.includes("persistent_state") &&
      report.stateStore === "memory"
    ) {
      unmet.push({
        task,
        requirement: "persistent_state",
        detail: "state store is in-memory; restart loses replay/sequence state",
      });
    }
    if (requirements.includes("kill_switch_writable") && !report.killFileWritable) {
      unmet.push({
        task,
        requirement: "kill_switch_writable",
        detail: "kill-switch file directory is not writable",
      });
    }
    if (requirements.includes("risk_fail_closed") && !report.riskFailClosed) {
      unmet.push({
        task,
        requirement: "risk_fail_closed",
        detail: "pre-trade risk check is fail-open on read errors",
      });
    }
    if (
      requirements.includes("due_diligence_verifier") &&
      report.dueDiligence === "unavailable"
    ) {
      unmet.push({
        task,
        requirement: "due_diligence_verifier",
        detail: "no due-diligence verifier configured",
      });
    }

    // Adapter-level requirements are checked per task that has an adapter.
    const profile = report.adapters[task];
    if (profile) {
      for (const u of adapterUnmet(task, profile, requirements)) unmet.push(u);
    }

    // Apply waivers: a waiver for a non-waivable requirement is itself an
    // unmet item ("cannot be waived"); valid waivers are reported.
    for (let i = unmet.length - 1; i >= 0; i--) {
      const u = unmet[i];
      if (!isWaived(u.task, u.requirement)) continue;
      if (NON_WAIVABLE.has(u.requirement)) {
        u.detail = "cannot be waived";
        continue;
      }
      unmet.splice(i, 1);
      waived.push({ task: u.task, requirement: u.requirement });
    }
  }

  // Waivers that match nothing are ignored silently; malformed ones were
  // already rejected by parseWaivers.
  return { unmet, waived };
}
