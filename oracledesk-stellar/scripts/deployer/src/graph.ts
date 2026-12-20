import {
  collectRefs,
  CONTRACT_ORDER,
  type ArgValue,
  type ContractName,
  type DeploymentManifest,
} from "./manifest.ts";

export class ManifestCycleError extends Error {
  constructor(cycle: string[]) {
    super(`Manifest contract reference cycle: ${cycle.join(" -> ")}`);
    this.name = "ManifestCycleError";
  }
}

const CONTRACT_REF = /^\$\{contracts\.([a-z_]+)\}$/;

/**
 * Derives deploy order from `${contracts.*}` references in each contract's
 * constructor args: a referenced contract deploys first (#477). The
 * market_core -> {treasury, resolver} edges are dropped because market-core
 * is deployed first with placeholder constructor addresses and wired by the
 * two-step propose/accept handshake afterwards. Any other cycle throws
 * ManifestCycleError.
 */
export function deployOrder(manifest: DeploymentManifest): ContractName[] {
  const names = CONTRACT_ORDER.filter((n) => manifest.contracts[n] !== undefined);
  const present = new Set(names);

  // deps[c] = contracts that must deploy before c.
  const deps = new Map<ContractName, Set<ContractName>>();
  for (const name of names) deps.set(name, new Set());

  for (const name of names) {
    const spec = manifest.contracts[name]!;
    const refs = new Set<string>();
    for (const v of Object.values(spec.args ?? {})) {
      for (const ref of collectRefs(v as ArgValue)) refs.add(ref);
    }
    for (const ref of refs) {
      const m = CONTRACT_REF.exec(ref);
      if (!m) continue;
      const dep = m[1] as ContractName;
      if (!present.has(dep) || dep === name) continue;
      // The market-core circular reference is resolved by wiring, not order.
      if (name === "market_core" && (dep === "treasury" || dep === "resolver")) continue;
      deps.get(name)!.add(dep);
    }
  }

  // Kahn's algorithm with CONTRACT_ORDER tie-break for determinism.
  const remaining = new Map(names.map((n) => [n, deps.get(n)!]));
  const order: ContractName[] = [];
  const done = new Set<ContractName>();
  for (;;) {
    const ready = names.filter((n) => !done.has(n) && [...remaining.get(n)!].every((d) => done.has(d)));
    if (ready.length === 0) break;
    const next = ready[0]!;
    order.push(next);
    done.add(next);
  }
  if (order.length !== names.length) {
    const stuck = names.filter((n) => !done.has(n));
    // Reconstruct one cycle for the error message.
    const cycle: string[] = [];
    let cur: ContractName | undefined = stuck[0];
    const seen = new Set<ContractName>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      cycle.push(cur);
      cur = [...remaining.get(cur)!].find((d) => !done.has(d));
    }
    if (cur) cycle.push(cur);
    throw new ManifestCycleError(cycle.length > 1 ? cycle : stuck);
  }
  return order;
}
