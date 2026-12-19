import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { calcBuy, calcSell, seedReserves } from "../core/fpmm.js";
import { evaluateAgentRisk } from "../core/risk.js";
import { executionOrder, runSimulation, type SimConfig } from "./engine.js";
import { checkInvariants, Ledger, SimContractError, SimMarketCore, type Outcome } from "./market.js";
import { compareExit } from "./exit-compare.js";
import { runExperiment, substitute, toJson, type ExperimentConfig } from "./report.js";
import { Rng } from "./rng.js";
import { BUCKET_SECONDS, defaultCreationPolicy, SimTreasury, type TreasuryRiskOptions } from "./treasury.js";
import type { AgentContext, PendingOrder } from "./types.js";
import { OracleDeskTrader } from "./agents/oracledesk.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const loadConfig = (name: string) => JSON.parse(readFileSync(join(HERE, "configs", `${name}.json`), "utf8")) as ExperimentConfig;
const USDC = 10_000_000n;
const DAY = 86_400n;

function core(feeBps = 100n, protocolShareBps = 10_000n) {
  const ledger = new Ledger();
  const c = new SimMarketCore(ledger, { feeBps, protocolShareBps, feeRecipient: "protocol" });
  return { ledger, core: c };
}

const throwsCode = (fn: () => unknown, code: string) =>
  assert.throws(fn, (e: unknown) => e instanceof SimContractError && e.code === code, `expected ${code}`);

test("rng is deterministic and fork() streams are independent of draw order", () => {
  const a = new Rng(42n);
  const b = new Rng(42n);
  assert.deepEqual([a.nextU32(), a.nextU32(), a.float()], [b.nextU32(), b.nextU32(), b.float()]);
  const fresh = new Rng(42n).fork("x").nextU32();
  const used = new Rng(42n);
  for (let i = 0; i < 100; i++) used.nextU32();
  assert.equal(used.fork("x").nextU32(), fresh, "fork depends on seed+label only");
  assert.notEqual(new Rng(42n).fork("y").nextU32(), fresh);
  for (let i = 0; i < 1000; i++) {
    const v = a.bigBetween(5n, 9n);
    assert.ok(v >= 5n && v <= 9n);
  }
});

test("same seed and config produce byte-identical results JSON", () => {
  const cfg = { ...loadConfig("mixed"), steps: 120 };
  const first = toJson(runExperiment(cfg, 9n, 2));
  assert.equal(toJson(runExperiment(cfg, 9n, 2)), first);
  assert.notEqual(toJson(runExperiment(cfg, 10n, 2)), first, "a different seed changes the results");
});

test("invariants hold over 10k random steps with all agent types", () => {
  const cfg: SimConfig = {
    ...loadConfig("mixed"),
    steps: 10_000,
    agents: loadConfig("mixed").agents.map((a) =>
      a.type === "oracledesk-maker" ? { ...a, everySteps: 40, maxMarkets: 1_000, closeInSteps: 100 } : a,
    ),
  };
  // Invariants are asserted inside every mutation; any violation throws.
  const r = runSimulation(cfg, 2024n);
  assert.ok(r.markets.length > 50, `markets created: ${r.markets.length}`);
  assert.ok(r.fills > 10_000, `fills: ${r.fills}`);
  const kinds = new Set(r.markets.map((m) => m.resolution));
  assert.ok(kinds.has("yes") && kinds.has("no") && kinds.has("void"));
  assert.ok(r.reverts["sell:InsufficientShares"]! > 0, "oversized noise sells revert, not clamp");
});

test("collateral conservation: deposits == payouts + fees + dust + remaining after full settlement", () => {
  const r = runSimulation({ ...loadConfig("mixed"), steps: 300 }, 5n);
  const pnl = Object.values(r.pnl).reduce((a, b) => a + b, 0n);
  const dust = r.markets.reduce((a, m) => a + m.dust, 0n);
  const fees = r.markets.reduce((a, m) => a + m.feesSwept, 0n);
  assert.equal(r.sinks.protocol, fees);
  assert.equal(r.sinks.network, r.txCosts);
  // Every unit an agent lost went to another agent, a fee sink, tx costs or dust.
  assert.equal(pnl + r.sinks.protocol + r.sinks.network + dust, 0n);

  // And directly, per market, on a hand-driven market-core.
  const { ledger, core: c } = core(150n, 6_000n);
  for (const who of ["lp", "a", "b"]) ledger.mint(who, 10_000n * USDC);
  const id = c.createMarket("lp", 500n * USDC, 6_300n, 1_000n, 0n);
  c.buy("a", id, "Yes", 77n * USDC + 3n, 0n, 10n);
  c.buy("b", id, "No", 41n * USDC + 7n, 0n, 20n);
  c.sell("a", id, "Yes", 20n * USDC + 1n, 10n ** 15n, 30n);
  c.claimLpFees(id);
  c.resolve(id, "No", 1_000n);
  for (const h of ["a", "b", "lp"]) c.redeem(h, id);
  c.claimPoolRemainder(id);
  c.sweepFees(id);
  const m = c.market(id);
  const f = m.flows;
  assert.equal(f.deposited, f.soldOut + f.redeemed + f.poolClaim + f.lpFeesClaimed + f.feesSwept + m.balance);
  assert.ok(m.balance >= 0n);
  assert.equal(ledger.total(), 30_000n * USDC);
});

test("SimMarket buy/sell match calcBuy/calcSell exactly (differential vs fpmm.ts)", () => {
  const rng = new Rng(77n);
  for (const yesBps of [100n, 2_500n, 5_000n, 7_300n, 9_900n]) {
    const { ledger, core: c } = core(120n);
    ledger.mint("lp", 1_000n * USDC);
    ledger.mint("t", 100_000n * USDC);
    const seed = 1_000n * USDC;
    const id = c.createMarket("lp", seed, yesBps, 10_000n, 0n);
    const s = seedReserves(seed, yesBps);
    // Seed leftovers credited to the creator, or the invariants would fail here.
    assert.deepEqual(c.market(id).positions.lp ?? { yes: 0n, no: 0n }, { yes: s.creatorYes, no: s.creatorNo });
    let rYes = s.reserveYes;
    let rNo = s.reserveNo;
    for (let i = 0; i < 300; i++) {
      const outcome: Outcome = rng.chance(0.5) ? "Yes" : "No";
      const yes = outcome === "Yes";
      const pos = c.market(id).positions.t ?? { yes: 0n, no: 0n };
      const held = yes ? pos.yes : pos.no;
      if (held > 10n * USDC && rng.chance(0.4)) {
        const out = rng.bigBetween(1n, held / 4n);
        let q;
        try {
          q = calcSell(yes ? rYes : rNo, yes ? rNo : rYes, out, 120n);
        } catch {
          continue;
        }
        if (q.sharesIn > held) continue;
        assert.equal(c.sell("t", id, outcome, out, held, 1n), q.sharesIn);
        [rYes, rNo] = yes ? [q.newReserveSold, q.newReserveOther] : [q.newReserveOther, q.newReserveSold];
      } else {
        const amt = rng.bigBetween(1n * USDC, 300n * USDC);
        const q = calcBuy(yes ? rYes : rNo, yes ? rNo : rYes, amt, 120n);
        assert.equal(c.buy("t", id, outcome, amt, q.sharesOut, 1n), q.sharesOut);
        [rYes, rNo] = yes ? [q.newReserveBought, q.newReserveOther] : [q.newReserveOther, q.newReserveBought];
      }
      assert.equal(c.market(id).reserveYes, rYes);
      assert.equal(c.market(id).reserveNo, rNo);
    }
  }
});

test("SimMarket mirrors market-core preconditions and error names", () => {
  const { ledger, core: c } = core();
  ledger.mint("lp", 10_000n * USDC);
  ledger.mint("t", 10n * USDC);
  throwsCode(() => c.createMarket("lp", 99n * USDC, 5_000n, 100n, 0n), "InvalidAmount");
  throwsCode(() => c.createMarket("lp", 100n * USDC, 99n, 100n, 0n), "InvalidProbability");
  throwsCode(() => c.createMarket("lp", 100n * USDC, 5_000n, 0n, 0n), "InvalidCloseTime");
  const id = c.createMarket("lp", 100n * USDC, 5_000n, 100n, 0n);
  throwsCode(() => c.buy("t", id, "Yes", 1n * USDC, 10n ** 12n, 1n), "SlippageExceeded");
  throwsCode(() => c.sell("t", id, "Yes", 1n * USDC, 10n ** 15n, 1n), "InsufficientShares");
  throwsCode(() => c.buy("t", id, "Yes", 1n * USDC, 0n, 100n), "MarketClosed");
  throwsCode(() => c.redeem("t", id), "NotFinal");
  throwsCode(() => c.resolve(id, "Yes", 99n), "NotClosedYet");
  c.resolve(id, "Yes", 100n);
  throwsCode(() => c.buy("t", id, "Yes", 1n * USDC, 0n, 1n), "MarketNotOpen");
  throwsCode(() => c.redeem("t", id), "NothingToRedeem");
  c.claimPoolRemainder(id);
  throwsCode(() => c.claimPoolRemainder(id), "AlreadyClaimed");
  throwsCode(() => c.buy("t", 99, "Yes", 1n, 0n, 1n), "MarketNotFound");
});

function treasuryWorld(caps: { maxTrade: bigint; maxMarket: bigint; maxDaily: bigint }, risk?: TreasuryRiskOptions) {
  const { ledger, core: c } = core();
  ledger.mint("lp", 1_000n * USDC);
  ledger.mint("tr", 10_000n * USDC);
  const id = c.createMarket("lp", 1_000n * USDC, 5_000n, 1_000_000n, 0n);
  const tr = new SimTreasury("tr", ledger, c, caps, {}, risk);
  return { ledger, core: c, tr, id };
}

test("SimTreasury daily window resets on first call after 86400s of sim time", () => {
  // The contract's window is 25 hourly buckets (the trade's hour plus the 24
  // before it): usage stays counted for the whole 24h and is gone on the
  // first call once the next hour starts.
  const { tr, id } = treasuryWorld({ maxTrade: 100n * USDC, maxMarket: 10_000n * USDC, maxDaily: 100n * USDC });
  const t0 = 10n * BUCKET_SECONDS;
  tr.agentBuy("od", id, "Yes", 100n * USDC, 0n, t0);
  throwsCode(() => tr.agentBuy("od", id, "Yes", 1n * USDC, 0n, t0 + 3_600n), "DailyCapExceeded");
  throwsCode(() => tr.agentBuy("od", id, "Yes", 1n * USDC, 0n, t0 + DAY), "DailyCapExceeded");
  assert.equal(tr.dailyUsage(t0 + DAY + BUCKET_SECONDS), 0n);
  tr.agentBuy("od", id, "Yes", 100n * USDC, 0n, t0 + DAY + BUCKET_SECONDS);
  assert.equal(tr.stats.bindings.DailyCapExceeded, 2);
});

test("cap failure reverts the market mutation (atomicity)", () => {
  const { ledger, core: c, tr, id } = treasuryWorld({ maxTrade: 100n * USDC, maxMarket: 150n * USDC, maxDaily: 1_000n * USDC });
  throwsCode(() => tr.agentBuy("od", id, "Yes", 101n * USDC, 0n, 1n), "TradeCapExceeded");
  tr.agentBuy("od", id, "Yes", 100n * USDC, 0n, 1n);
  const before = structuredClone({ core: c.state, ledger: ledger.state, tr: tr.state });
  // Passes the per-trade check and market-core, then fails max_market.
  throwsCode(() => tr.agentBuy("od", id, "No", 60n * USDC, 0n, 2n), "MarketCapExceeded");
  assert.deepEqual({ core: c.state, ledger: ledger.state, tr: tr.state }, before);
  checkInvariants(c.market(id));
  // Sells are uncapped.
  tr.agentSell("od", id, "Yes", 10n * USDC, 10n ** 15n, 3n);
  assert.equal(tr.marketExposure(id), 100n * USDC);
});

test("sandwich ordering executes front-run before victim and back-run after", () => {
  const o = (seq: number, agentId: string, extra: Partial<PendingOrder> = {}): PendingOrder =>
    ({ kind: "buy", marketId: 0, outcome: "Yes", collateralIn: 1n, minSharesOut: 0n, agentId, seq, ...extra }) as PendingOrder;
  const pending = [
    o(0, "a"),
    o(1, "victim"),
    o(2, "b"),
    o(3, "mev", { sandwich: { victim: 1, leg: "front" } }),
    o(4, "mev", { kind: "sellShares", shares: "all", sandwich: { victim: 1, leg: "back" } } as Partial<PendingOrder>),
  ];
  for (let s = 0n; s < 20n; s++) {
    const seqs = executionOrder(pending, "sandwich", new Rng(s)).map((x) => x.seq);
    const v = seqs.indexOf(1);
    assert.equal(seqs[v - 1], 3, `front-run right before victim: ${seqs}`);
    assert.equal(seqs[v + 1], 4, `back-run right after victim: ${seqs}`);
    assert.equal(seqs.length, 5);
  }
  // Without the sandwich policy, legs are just shuffled in.
  assert.deepEqual(executionOrder(pending, "shuffle", new Rng(1n)).map((x) => x.seq).sort(), [0, 1, 2, 3, 4]);

  // End to end: a victim with min_shares_out 0 is filled after the front-run.
  const cfg: SimConfig = { ...loadConfig("sandwich"), steps: 100 };
  delete (cfg as ExperimentConfig).sweep;
  const od = cfg.agents.find((a) => a.type === "oracledesk-trader")!;
  const unprotected = runSimulation({ ...cfg, agents: cfg.agents.map((a) => (a === od ? { ...a, slippageBps: null } : a)) }, 3n);
  const protectedRun = runSimulation({ ...cfg, agents: cfg.agents.map((a) => (a === od ? { ...a, slippageBps: 50 } : a)) }, 3n);
  // The risk mirror reports the same bound as `SlippageFloor` before market-core's `SlippageExceeded` (#491).
  const slipped = (r: ReturnType<typeof runSimulation>) =>
    (r.reverts["buy:SlippageFloor"] ?? 0) + (r.reverts["buy:SlippageExceeded"] ?? 0);
  assert.ok(slipped(protectedRun) > slipped(unprotected));
});

test("void settlement pays (yes+no)/2 floor and records dust", () => {
  const { ledger, core: c } = core(100n);
  for (const who of ["lp", "a", "b"]) ledger.mint(who, 1_000n * USDC);
  const id = c.createMarket("lp", 300n * USDC, 6_700n, 100n, 0n);
  c.buy("a", id, "Yes", 33n * USDC + 1n, 0n, 1n);
  c.buy("b", id, "No", 17n * USDC + 3n, 0n, 1n);
  c.buy("b", id, "Yes", 5n * USDC + 7n, 0n, 1n);
  c.voidMarket(id);
  const m = c.market(id);
  for (const h of ["a", "b", "lp"]) {
    const p = { ...m.positions[h]! };
    const before = ledger.balance(h);
    assert.equal(c.redeem(h, id), (p.yes + p.no) / 2n);
    assert.equal(ledger.balance(h) - before, (p.yes + p.no) / 2n);
  }
  const pool = (m.reserveYes + m.reserveNo) / 2n;
  assert.equal(c.claimPoolRemainder(id), pool);
  c.sweepFees(id);
  // Floors leave dust behind; it is reported, never paid out.
  const f = c.market(id).flows;
  assert.equal(c.market(id).balance, f.deposited - f.redeemed - f.poolClaim - f.lpFeesClaimed - f.feesSwept);
  assert.ok(c.market(id).balance >= 0n);
  const runs = runSimulation({ ...loadConfig("mixed"), steps: 200 }, 11n).markets.filter((x) => x.resolution === "void");
  assert.ok(runs.every((x) => x.dust >= 0n));
});

test("exit-policy config is deterministic, sells only with exits on, and never oversells (#342)", () => {
  const cfg = loadConfig("exit-policy");
  const { sweep: _sweep, ...base } = cfg;
  const arm = (enabled: boolean) => ({ ...substitute(base as SimConfig, "exit", enabled), steps: 120 });
  const a = runSimulation(arm(true), 5n);
  const b = runSimulation(arm(true), 5n);
  assert.equal(toJson(a), toJson(b), "same seed, same result");
  const hold = runSimulation(arm(false), 5n);
  assert.notEqual(toJson(hold.pnl), toJson(a.pnl), "the exit arm trades differently");
  assert.ok(a.maxDrawdown >= 0n && hold.maxDrawdown >= 0n);
  const c = compareExit(cfg, 3n, 2);
  assert.deepEqual(c, compareExit(cfg, 3n, 2));
});

test("OracleDeskTrader exit sells within the held position and respects the impact clamp (#342)", () => {
  const exit = {
    params: { takeProfitBps: 2_500n, stopLossBps: 2_000n, reversalBps: 300n, preCloseSecs: 1_800n, preCloseKeepFraction: 5_000n, hysteresisBps: 200n, cooldownSecs: 600n },
    sizing: { impactMarginBps: 50n, minExitStroops: 1_000_000n, limitToleranceBps: 200n, deadlineSecs: 300n },
    policy: { maxImpactBps: 500n, maxSlippageBps: 100n, minSellPriceBps: 0n },
    uncertaintyBps: 300n,
  };
  const ctx = { signal: () => 7_000, nextMarketSignal: () => 5_000 };
  const trader = new OracleDeskTrader("od", "treasury:od", ctx, {
    signalGroup: "od", signalNoiseBps: 0, minEdgeBps: 300, tradeSize: 100n * USDC, sizing: "fixed", slippageBps: 50, strategy: "legacy", exit,
  });
  const [reserveYes, reserveNo] = [1_000n * USDC, 1_000n * USDC];
  const market = { id: 0, yesBps: 5_000n, reserveYes, reserveNo, feeBps: 100n, closeTime: 100_000n, creator: "lp", setsMinted: 1_000n * USDC };
  // Step 1: buys YES (fair 70% vs price 50%).
  const buys = trader.act({ t: 0n, markets: [market], mempool: [], balance: 1_000n * USDC, positions: {} });
  assert.equal(buys[0]?.kind, "buy");
  // Step 2: the buy filled; 30 minutes from close, so pre-close sells half.
  const held = 180n * USDC;
  const orders = trader.act({ t: 98_500n, markets: [market], mempool: [], balance: 900n * USDC, positions: { 0: { yes: held, no: 0n } } });
  assert.equal(orders.length, 1);
  const o = orders[0]!;
  assert.equal(o.kind, "sell");
  if (o.kind !== "sell") return;
  assert.ok(o.maxSharesIn <= held);
  const q = calcSell(reserveYes, reserveNo, o.collateralOut, 100n);
  assert.ok(q.sharesIn <= held / 2n + 1n, "pre-close keeps half");
  const after = (q.newReserveOther * 10_000n) / (q.newReserveSold + q.newReserveOther);
  assert.ok(5_000n - after <= 450n, "impact within max - margin");
  // Step 3: cooldown, no re-entry in that market.
  assert.deepEqual(trader.act({ t: 98_600n, markets: [market], mempool: [], balance: 900n * USDC, positions: { 0: { yes: held, no: 0n } } }), []);
});

test("production strategy sizes within the treasury caps (#491)", () => {
  const { ledger, core: c } = core();
  ledger.mint("lp", 1_000n * USDC);
  ledger.mint("tr", 10_000n * USDC);
  const id = c.createMarket("lp", 1_000n * USDC, 5_000n, 1_000_000n, 0n);
  const tr = new SimTreasury(
    "tr",
    ledger,
    c,
    { maxTrade: 100n * USDC, maxMarket: 40n * USDC, maxDaily: 1_000n * USDC },
    { od: { maxTrade: 30n * USDC, maxDaily: 1_000n * USDC } },
  );
  const now = 10n * BUCKET_SECONDS;
  tr.agentBuy("od", id, "Yes", 25n * USDC, 0n, now);
  const caps = tr.capsView("od", id, now);
  assert.equal(caps.maxTrade, 30n * USDC, "per-agent max_trade");
  assert.equal(caps.marketExposure, 25n * USDC);
  assert.equal(caps.dailyUsed, 25n * USDC);
  assert.equal(caps.dailyHeadroom, 975n * USDC);
  assert.equal(caps.availableCapital, 975n * USDC, "min(balance, daily headroom)");
  const ctx: AgentContext = {
    signal: () => 7_000,
    nextMarketSignal: () => 5_000,
    treasuryView: (agentId) => ({
      caps: (marketId) => tr.capsView(agentId, marketId, now),
      holdings: (marketId) => tr.holdings(marketId),
      risk: (marketId) => tr.riskState(agentId, marketId, now),
    }),
  };
  const trader = new OracleDeskTrader("od", "tr", ctx, {
    signalGroup: "od",
    signalNoiseBps: 0,
    minEdgeBps: 300,
    tradeSize: 100n * USDC,
    sizing: "fixed",
    slippageBps: 50,
    sizingParams: { kellyFractionNumerator: 1n, kellyFractionDenominator: 1n, bufferBps: 25n, slippageBps: 50n, minTradeStroops: 1n },
    uncertaintyBps: 0n,
  });
  const m = c.market(id);
  const orders = trader.act({
    t: now,
    markets: [{
      id,
      yesBps: c.priceYes(id),
      reserveYes: m.reserveYes,
      reserveNo: m.reserveNo,
      feeBps: m.feeBps,
      closeTime: m.closeTime,
      creator: m.creator,
      setsMinted: m.setsMinted,
    }],
    mempool: [],
    balance: ledger.balance("tr"),
    positions: {},
  });
  const buy = orders.find((o) => o.kind === "buy");
  assert.ok(buy, "the default (production) path sized a buy");
  if (buy.kind !== "buy") throw new Error("unreachable");
  assert.ok(buy.collateralIn > 0n && buy.collateralIn <= 15n * USDC, `size ${buy.collateralIn} within the max_market headroom`);
  assert.ok(buy.minSharesOut > 0n);
});

test("strategy legacy reproduces the fixed and edge sizing (#491)", () => {
  const ctx: AgentContext = { signal: () => 5_500, nextMarketSignal: () => 5_000 };
  const market = { id: 0, yesBps: 5_000n, reserveYes: 1_000n * USDC, reserveNo: 1_000n * USDC, feeBps: 100n, closeTime: 100_000n, creator: "lp", setsMinted: 1_000n * USDC };
  const obs = { t: 0n, markets: [market], mempool: [], balance: 1_000n * USDC, positions: {} };
  const fixed = new OracleDeskTrader("od", "t", ctx, {
    signalGroup: "g", signalNoiseBps: 0, minEdgeBps: 300, tradeSize: 50n * USDC,
    sizing: "fixed", slippageBps: 50, strategy: "legacy",
  }).act(obs);
  const fixedBuy = fixed.find((o) => o.kind === "buy");
  assert.ok(fixedBuy, "legacy fixed trades");
  if (fixedBuy.kind !== "buy") throw new Error("unreachable");
  assert.equal(fixedBuy.collateralIn, 50n * USDC);
  const q = calcBuy(market.reserveYes, market.reserveNo, fixedBuy.collateralIn, market.feeBps);
  assert.equal(fixedBuy.minSharesOut, (q.sharesOut * (10_000n - 50n)) / 10_000n, "quote-based min_shares_out");

  const edge = new OracleDeskTrader("od", "t", ctx, {
    signalGroup: "g", signalNoiseBps: 0, minEdgeBps: 300, tradeSize: 50n * USDC,
    sizing: "edge", edgeScaleBps: 2_000, slippageBps: 50, strategy: "legacy",
  }).act(obs);
  const edgeBuy = edge.find((o) => o.kind === "buy");
  assert.ok(edgeBuy, "legacy edge trades");
  if (edgeBuy.kind !== "buy") throw new Error("unreachable");
  assert.equal(edgeBuy.collateralIn, (50n * USDC * 500n) / 2_000n, "edge-proportional size");
});

test("the risk mirror reports no unverifiable checks in the sim (#491)", () => {
  const now = 10n * BUCKET_SECONDS;
  const { tr, id } = treasuryWorld({ maxTrade: 100n * USDC, maxMarket: 10_000n * USDC, maxDaily: 10_000n * USDC });
  const buy = evaluateAgentRisk(
    { kind: "buy", amount: 10n * USDC, priceBeforeBps: 5_000n, priceAfterBps: 5_100n, quotedShares: 1_000n, minSharesOut: 990n },
    tr.riskState("od", id, now),
  );
  assert.deepEqual(buy.unverifiable, []);
  const create = evaluateAgentRisk(
    {
      kind: "create",
      seedAmount: 100n * USDC,
      closeTime: now + 3_600n,
      category: "Crypto",
      initialYesBps: 5_000n,
      creationPolicy: defaultCreationPolicy(1_000n * USDC),
      creationBuckets: [],
    },
    tr.riskState("od", undefined, now),
  );
  assert.deepEqual(create.unverifiable, []);
});

test("a narrow price band rejects the buy and reverts the market (#491)", () => {
  const { ledger, core: c, tr, id } = treasuryWorld(
    { maxTrade: 100n * USDC, maxMarket: 10_000n * USDC, maxDaily: 10_000n * USDC },
    { price: { maxBuyPriceBps: 4_000n, minSellPriceBps: 0n, maxImpactBps: 10_000n, maxSlippageBps: 10_000n } },
  );
  const before = structuredClone({ core: c.state, ledger: ledger.state, tr: tr.state });
  throwsCode(() => tr.agentBuy("od", id, "Yes", 10n * USDC, 0n, 1n), "PriceBandExceeded");
  assert.deepEqual({ core: c.state, ledger: ledger.state, tr: tr.state }, before, "the market mutation is reverted");
});

test("max_net_exposure rejects buys above the configured cap (#491)", () => {
  const { tr, id } = treasuryWorld(
    { maxTrade: 100n * USDC, maxMarket: 10_000n * USDC, maxDaily: 10_000n * USDC },
    { maxNetExposure: 50n * USDC },
  );
  tr.agentBuy("od", id, "Yes", 40n * USDC, 0n, 1n);
  throwsCode(() => tr.agentBuy("od", id, "No", 20n * USDC, 0n, 2n), "NetExposureExceeded");
  assert.equal(tr.marketExposure(id), 40n * USDC, "the rejected buy did not count");
});
