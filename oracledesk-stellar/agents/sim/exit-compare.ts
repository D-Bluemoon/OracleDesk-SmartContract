#!/usr/bin/env -S npx tsx
/**
 * Paired hold-vs-exit comparison for the trader exit policy (#342).
 *
 *   npx tsx sim/exit-compare.ts --config sim/configs/exit-policy.json --seed 1 --runs 200
 *
 * Unlike `cli.ts` sweeps (which draw fresh seeds per sweep point), both arms
 * here replay the *same* world seeds, so the difference is the policy alone.
 * Reports, for the OracleDesk treasuries: mean PnL, stdev, the worst run,
 * mean and worst mark-to-market max drawdown, a Sharpe-like ratio
 * (mean / stdev of per-run PnL) and the mean paired difference.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runSimulation, type SimConfig } from "./engine.js";
import { runSeed, substitute, type ExperimentConfig } from "./report.js";

const USDC = 10_000_000;

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1]! : fallback;
}

export interface ArmStats {
  mean: number;
  stdev: number;
  worst: number;
  meanDrawdown: number;
  worstDrawdown: number;
  sharpe: number;
}

export function armStats(pnl: number[], dd: number[]): ArmStats {
  const n = pnl.length;
  const mean = pnl.reduce((a, b) => a + b, 0) / n;
  const stdev = Math.sqrt(pnl.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  return {
    mean,
    stdev,
    worst: Math.min(...pnl),
    meanDrawdown: dd.reduce((a, b) => a + b, 0) / n,
    worstDrawdown: Math.max(...dd),
    sharpe: stdev > 0 ? mean / stdev : 0,
  };
}

export function compareExit(config: ExperimentConfig, seed: bigint, runs: number) {
  const { sweep: _sweep, ...base } = config;
  const arms = { hold: false, exit: true } as const;
  const out: Record<string, { pnl: number[]; dd: number[] }> = { hold: { pnl: [], dd: [] }, exit: { pnl: [], dd: [] } };
  for (let i = 0; i < runs; i++) {
    const s = runSeed(seed, i);
    for (const [name, enabled] of Object.entries(arms)) {
      const r = runSimulation(substitute(base as SimConfig, "exit", enabled), s, { checkInvariants: false });
      let pnl = 0n;
      for (const [account, v] of Object.entries(r.pnl)) if (account.startsWith("treasury:")) pnl += v;
      out[name]!.pnl.push(Number(pnl) / USDC);
      out[name]!.dd.push(Number(r.maxDrawdown) / USDC);
    }
  }
  const diff = out.exit!.pnl.map((v, i) => v - out.hold!.pnl[i]!);
  const d = armStats(diff, diff.map(() => 0));
  return {
    hold: armStats(out.hold!.pnl, out.hold!.dd),
    exit: armStats(out.exit!.pnl, out.exit!.dd),
    diff: { mean: d.mean, stderr: d.stdev / Math.sqrt(runs), wins: diff.filter((x) => x > 0).length },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = JSON.parse(readFileSync(resolve(arg("config", "sim/configs/exit-policy.json")), "utf8")) as ExperimentConfig;
  const seed = BigInt(arg("seed", "1"));
  const runs = Number(arg("runs", "200"));
  const started = Date.now();
  const r = compareExit(config, seed, runs);
  const f = (x: number, d = 2) => x.toFixed(d);
  console.log(`# ${config.name}: hold vs exit, seed ${seed}, ${runs} paired runs\n`);
  console.log("| arm | mean PnL | stdev | worst run | mean max DD | worst max DD | Sharpe-like |");
  console.log("|---|---|---|---|---|---|---|");
  for (const k of ["hold", "exit"] as const) {
    const a = r[k];
    console.log(`| ${k} | ${f(a.mean)} | ${f(a.stdev)} | ${f(a.worst)} | ${f(a.meanDrawdown)} | ${f(a.worstDrawdown)} | ${f(a.sharpe, 3)} |`);
  }
  console.log(`\nexit − hold: ${f(r.diff.mean)} ± ${f(r.diff.stderr)} USDC (mean ± s.e.), exit better in ${r.diff.wins}/${runs} runs`);
  console.log(`(${((Date.now() - started) / 1000).toFixed(1)}s)`);
}
