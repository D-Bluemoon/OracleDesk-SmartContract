/**
 * Startup & periodic deployed-contract wasm hash, interface, and wiring
 * verification for agents and x402 (#353).
 */

import { createHash } from "node:crypto";

export type ContractCheckStatus =
  | "exact"
  | "compatible"
  | "incompatible"
  | "record_mismatch"
  | "unverifiable";

export interface ContractDeploymentExpectation {
  name: string;
  id: string;
  bindingsWasmHash: string;
  /** Expected wasm hash from deployments/<network>.json (omitted on env override). */
  recordWasmHash?: string;
  /** Function names this process actually invokes on the contract. */
  usedFunctions: string[];
}

export interface ContractExecutableInfo {
  wasmHash: string | null;
  kind: "wasm" | "stellar_asset";
  archived?: boolean;
}

export interface FunctionSignatureSpec {
  name: string;
  inputs: string[];
  output: string;
}

export interface DeploymentProbe {
  executables(ids: string[]): Promise<Map<string, ContractExecutableInfo>>;
  functionSpecs?(wasmHash: string): Promise<Map<string, FunctionSignatureSpec> | null>;
  wiringChecks?(): Promise<WiringCheckResult[]>;
}

export interface WiringCheckResult {
  check: string;
  expected: string;
  actual: string;
  ok: boolean;
}

export interface ContractCheckResult {
  name: string;
  id: string;
  expected: string;
  onchain: string | null;
  status: ContractCheckStatus;
  diff?: string[];
}

export interface DeploymentCheckReport {
  network: string;
  rpc: string;
  ok: boolean;
  contracts: ContractCheckResult[];
  wiring: WiringCheckResult[];
}

export interface VerifyDeploymentOptions {
  network: string;
  rpc: string;
  mode: "live" | "dry-run";
  allowCompatibleWasm?: boolean;
  expectations: ContractDeploymentExpectation[];
  expectedSpecs?: Map<string, Map<string, FunctionSignatureSpec>>;
  probe: DeploymentProbe;
}

export function computeWasmSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function diffUsedFunctions(
  usedFunctions: string[],
  expected: Map<string, FunctionSignatureSpec>,
  actual: Map<string, FunctionSignatureSpec>
): string[] {
  const diffs: string[] = [];
  for (const fn of usedFunctions) {
    const exp = expected.get(fn);
    const act = actual.get(fn);
    if (!act) {
      diffs.push(`missing function ${fn}`);
      continue;
    }
    if (!exp) continue;
    const expSig = `(${exp.inputs.join(",")})->${exp.output}`;
    const actSig = `(${act.inputs.join(",")})->${act.output}`;
    if (expSig !== actSig) {
      diffs.push(`${fn}: expected ${expSig}, on-chain ${actSig}`);
    }
  }
  return diffs;
}

export async function verifyDeployment(
  options: VerifyDeploymentOptions
): Promise<DeploymentCheckReport> {
  const ids = options.expectations.map((e) => e.id);
  const execMap = await options.probe.executables(ids);
  const contracts: ContractCheckResult[] = [];

  for (const exp of options.expectations) {
    const info = execMap.get(exp.id);
    if (!info || info.archived || !info.wasmHash) {
      contracts.push({
        name: exp.name,
        id: exp.id,
        expected: exp.bindingsWasmHash,
        onchain: info?.wasmHash ?? null,
        status: "unverifiable",
      });
      continue;
    }

    if (exp.recordWasmHash && exp.recordWasmHash !== info.wasmHash) {
      contracts.push({
        name: exp.name,
        id: exp.id,
        expected: exp.bindingsWasmHash,
        onchain: info.wasmHash,
        status: "record_mismatch",
        diff: [`deployment record wasm_hash ${exp.recordWasmHash} != on-chain ${info.wasmHash}`],
      });
      continue;
    }

    if (exp.bindingsWasmHash === info.wasmHash) {
      contracts.push({
        name: exp.name,
        id: exp.id,
        expected: exp.bindingsWasmHash,
        onchain: info.wasmHash,
        status: "exact",
      });
      continue;
    }

    // Hash differs from bindings — compare used-function interfaces if available.
    const expectedFns = options.expectedSpecs?.get(exp.name);
    const actualFns = options.probe.functionSpecs
      ? await options.probe.functionSpecs(info.wasmHash)
      : null;

    if (!expectedFns || !actualFns) {
      contracts.push({
        name: exp.name,
        id: exp.id,
        expected: exp.bindingsWasmHash,
        onchain: info.wasmHash,
        status: "unverifiable",
      });
      continue;
    }

    const diff = diffUsedFunctions(exp.usedFunctions, expectedFns, actualFns);
    contracts.push({
      name: exp.name,
      id: exp.id,
      expected: exp.bindingsWasmHash,
      onchain: info.wasmHash,
      status: diff.length === 0 ? "compatible" : "incompatible",
      ...(diff.length > 0 ? { diff } : {}),
    });
  }

  const wiring = options.probe.wiringChecks ? await options.probe.wiringChecks() : [];
  const allowCompat = Boolean(options.allowCompatibleWasm) && options.network !== "mainnet";

  const contractsOk = contracts.every(
    (c) => c.status === "exact" || (allowCompat && c.status === "compatible")
  );
  const wiringOk = wiring.every((w) => w.ok);
  const ok = options.mode === "dry-run" ? true : contractsOk && wiringOk;

  return {
    network: options.network,
    rpc: options.rpc,
    ok,
    contracts,
    wiring,
  };
}
