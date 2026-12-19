import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ManifestCycleError,
  deployOrder,
} from "../src/graph.ts";
import { parseManifest, type DeploymentManifest } from "../src/manifest.ts";

function manifestWith(
  contracts: Record<string, { wasm: string; args: Record<string, unknown> }>
): DeploymentManifest {
  return parseManifest({
    network: "testnet",
    identities: { deployer: "oracledesk-deployer", agent: "oracledesk-agent" },
    collateral: { kind: "self-issued", code: "USDC" },
    contracts: Object.fromEntries(
      Object.entries(contracts).map(([k, v]) => [
        k,
        { wasm: `target/wasm32v1-none/release/${k}.wasm`, args: v.args },
      ])
    ),
    wiring: {
      market_core: {
        resolver: "${contracts.resolver}",
        treasury: "${contracts.treasury}",
        default_fee_bps: 100,
        paused: false,
      },
    },
    registry: { agents: ["${identities.agent}"] },
    funding: { treasury_min_balance: "10000000000000" },
  });
}

const BASE_CONTRACTS = {
  timelock: { args: { admin: "${identities.deployer}" } },
  market_core: {
    args: {
      admin: "${identities.deployer}",
      collateral: "${contracts.usdc}",
      treasury: "${contracts.treasury}",
      resolver: "${contracts.resolver}",
    },
  },
  resolver: {
    args: { admin: "${identities.deployer}", market_core: "${contracts.market_core}" },
  },
  treasury: {
    args: {
      admin: "${identities.deployer}",
      agent: "${identities.agent}",
      collateral: "${contracts.usdc}",
      market_core: "${contracts.market_core}",
      max_trade: "1",
      max_market: "2",
      max_daily: "3",
      max_net_exposure: "3",
      config_delay: "60",
      max_drawdown: "1",
      window_days: 1,
      creation_policy: {},
    },
  },
  reasoning_registry: {
    args: { admin: "${identities.deployer}", market_core: "${contracts.market_core}" },
  },
};

describe("deployOrder (#477)", () => {
  it("orders dependencies before dependents", () => {
    const order = deployOrder(manifestWith(BASE_CONTRACTS));
    assert.ok(order.indexOf("timelock") < order.indexOf("market_core"));
    assert.ok(order.indexOf("market_core") < order.indexOf("resolver"));
    assert.ok(order.indexOf("market_core") < order.indexOf("treasury"));
    assert.ok(order.indexOf("market_core") < order.indexOf("reasoning_registry"));
    // market_core's treasury/resolver constructor refs are wiring, not order.
    assert.ok(order.indexOf("market_core") < order.indexOf("treasury"));
  });

  it("orders timelock before contracts that reference it", () => {
    const m = manifestWith({
      ...BASE_CONTRACTS,
      router: {
        args: {
          market_core: "${contracts.market_core}",
          resolver: "${contracts.resolver}",
          reasoning_registry: "${contracts.reasoning_registry}",
        },
      },
      signer_stake: {
        args: { admin: "${contracts.timelock}", token: "${contracts.usdc}" },
      },
    });
    const order = deployOrder(m);
    assert.ok(order.indexOf("timelock") < order.indexOf("signer_stake"));
    assert.ok(order.indexOf("market_core") < order.indexOf("router"));
  });

  it("throws ManifestCycleError on a reference cycle", () => {
    const m = manifestWith({
      ...BASE_CONTRACTS,
      resolver: {
        args: {
          admin: "${identities.deployer}",
          market_core: "${contracts.market_core}",
          extra: "${contracts.reasoning_registry}",
        },
      },
      reasoning_registry: {
        args: {
          admin: "${identities.deployer}",
          market_core: "${contracts.market_core}",
          back: "${contracts.resolver}",
        },
      },
    });
    assert.throws(() => deployOrder(m), ManifestCycleError);
  });
});
