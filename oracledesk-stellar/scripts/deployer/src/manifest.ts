import { readFileSync } from "node:fs";

export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

export type CollateralSpec =
  | { kind: "self-issued"; code: "USDC" }
  | { kind: "existing"; id: string };

/** JSON-representable constructor argument (#477): structs and options included. */
export type ArgValue =
  | string
  | number
  | boolean
  | null
  | ArgValue[]
  | { [k: string]: ArgValue };

export type ContractName =
  | "market_core"
  | "resolver"
  | "treasury"
  | "reasoning_registry"
  | "timelock"
  | "router"
  | "signer_stake"
  | "outcome_token_factory"
  | "test_oracle";

/** Canonical deploy-order tie-break; graph edges take precedence. */
export const CONTRACT_ORDER: readonly ContractName[] = [
  "timelock",
  "market_core",
  "resolver",
  "treasury",
  "reasoning_registry",
  "router",
  "signer_stake",
  "outcome_token_factory",
  "test_oracle",
];

export const REQUIRED_CONTRACTS: readonly ContractName[] = [
  "market_core",
  "resolver",
  "treasury",
  "reasoning_registry",
  "timelock",
];

export interface ContractSpec {
  wasm: string;
  args: Record<string, ArgValue>;
  optional?: boolean;
}

export interface AdminSpec {
  handover: boolean;
  to: "${contracts.timelock}";
}

export interface DeploymentManifest {
  network: "testnet";
  identities: {
    deployer: string;
    agent: string;
  };
  collateral: CollateralSpec;
  contracts: Partial<Record<ContractName, ContractSpec>> &
    Required<Pick<Record<ContractName, ContractSpec>, (typeof REQUIRED_CONTRACTS)[number]>>;
  admin?: AdminSpec;
  wiring: {
    market_core: {
      resolver: string;
      treasury: string;
      default_fee_bps: number;
      paused: boolean;
    };
  };
  registry: {
    agents: string[];
  };
  funding: {
    treasury_min_balance: string;
  };
}

export function assertTestnetPassphrase(passphrase: string): void {
  if (passphrase !== TESTNET_PASSPHRASE) {
    throw new Error(
      `Refusing non-testnet network passphrase: expected "${TESTNET_PASSPHRASE}", got "${passphrase}".`
    );
  }
}

function parseBigIntField(name: string, raw: unknown): bigint {
  if (typeof raw !== "string" && typeof raw !== "number") {
    throw new Error(`Manifest field ${name} must be an integer string`);
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Manifest field ${name} must be a non-negative integer (got "${str}")`);
  }
  return BigInt(str);
}

const REF_PATTERN = /^\$\{(contracts|identities)\.([a-z_]+)\}$/;

/** Every `${contracts.<name>}` / `${identities.<name>}` reference inside an arg value. */
export function collectRefs(value: ArgValue, out: string[] = []): string[] {
  if (typeof value === "string") {
    if (REF_PATTERN.test(value)) out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) collectRefs(v, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectRefs(v, out);
  }
  return out;
}

/** Deep-resolves `${...}` refs; leaves unresolved refs untouched. */
export function resolveArgRefs(
  value: ArgValue,
  resolve: (ref: string) => string
): ArgValue {
  if (typeof value === "string") {
    return REF_PATTERN.test(value) ? resolve(value) : value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveArgRefs(v, resolve));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, resolveArgRefs(v, resolve)])
    );
  }
  return value;
}

/**
 * Validates the declarative testnet deployment manifest, including treasury
 * risk-cap ordering (`max_trade > 0`, `max_market >= max_trade`,
 * `max_daily >= max_market`) mirroring `treasury::__constructor`, and the
 * signer-stake admin pinning required by the timelock handover (#477).
 */
export function parseManifest(raw: unknown): DeploymentManifest {
  if (!raw || typeof raw !== "object") {
    throw new Error("Deployment manifest must be a JSON object");
  }
  const m = raw as Partial<DeploymentManifest>;
  if (m.network !== "testnet") {
    throw new Error(`Manifest network must be "testnet" (got "${String(m.network)}")`);
  }
  if (!m.identities?.deployer || !m.identities?.agent) {
    throw new Error("Manifest identities.deployer and identities.agent are required");
  }
  if (!m.collateral || (m.collateral.kind !== "self-issued" && m.collateral.kind !== "existing")) {
    throw new Error("Manifest collateral.kind must be 'self-issued' or 'existing'");
  }
  if (m.collateral.kind === "self-issued" && m.collateral.code !== "USDC") {
    throw new Error("Self-issued collateral code must be 'USDC'");
  }
  if (m.collateral.kind === "existing" && !m.collateral.id) {
    throw new Error("Existing collateral requires collateral.id");
  }
  for (const name of REQUIRED_CONTRACTS) {
    if (!m.contracts?.[name]?.wasm) {
      throw new Error(`Manifest contracts.${name}.wasm is required`);
    }
  }
  for (const [name, spec] of Object.entries(m.contracts ?? {})) {
    if (spec !== undefined && !spec.wasm) {
      throw new Error(`Manifest contracts.${name}.wasm is required`);
    }
  }
  if (m.admin !== undefined) {
    if (typeof m.admin !== "object" || m.admin.handover !== true || m.admin.to !== "${contracts.timelock}") {
      throw new Error('Manifest admin must be { "handover": true, "to": "${contracts.timelock}" }');
    }
  }
  if (!m.wiring?.market_core) {
    throw new Error("Manifest wiring.market_core is required");
  }
  if (!m.registry || !Array.isArray(m.registry.agents)) {
    throw new Error("Manifest registry.agents must be an array");
  }
  parseBigIntField("funding.treasury_min_balance", m.funding?.treasury_min_balance);

  const tArgs = m.contracts!.treasury!.args ?? {};
  const maxTrade = parseBigIntField("contracts.treasury.args.max_trade", tArgs["max_trade"]);
  const maxMarket = parseBigIntField("contracts.treasury.args.max_market", tArgs["max_market"]);
  const maxDaily = parseBigIntField("contracts.treasury.args.max_daily", tArgs["max_daily"]);

  if (maxTrade <= 0n || maxMarket < maxTrade || maxDaily < maxMarket) {
    throw new Error(
      `Invalid treasury caps in manifest: require 0 < max_trade (${maxTrade}) <= max_market (${maxMarket}) <= max_daily (${maxDaily})`
    );
  }

  // signer-stake has no admin rotation entrypoint: its constructor admin must
  // be the timelock when the handover is enabled (#477).
  if (m.admin?.handover && m.contracts?.signer_stake) {
    const admin = m.contracts.signer_stake.args?.["admin"];
    if (admin !== "${contracts.timelock}") {
      throw new Error(
        'Manifest contracts.signer_stake.args.admin must be "${contracts.timelock}" when admin.handover is enabled'
      );
    }
  }

  return m as DeploymentManifest;
}

export function loadManifest(path: string): DeploymentManifest {
  return parseManifest(JSON.parse(readFileSync(path, "utf8")));
}
