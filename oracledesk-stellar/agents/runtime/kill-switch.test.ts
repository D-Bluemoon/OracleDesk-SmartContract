import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runAgentd } from "../bin/agentd.js";
import { KillSwitch, type KillReason } from "./kill-switch.js";
import { memoryLogger } from "./log.js";
import { MemoryStateStore } from "./state.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "agent-kill-"));
}

test("kill reason survives a restart and rearm removes the marker", async () => {
  const dir = tempDir();
  try {
    const file = join(dir, "KILLED");
    const statePath = join(dir, "state.json");
    const log = memoryLogger();
    const reason = { code: "operator" as const, detail: "incident", at: 1_700_000_000_000 };
    await new KillSwitch({ state: new MemoryStateStore(), file, log }).trip(reason);
    const restarted = new KillSwitch({ state: new MemoryStateStore(), file, log });
    assert.deepEqual(restarted.tripped(), reason);
    await restarted.rearm("alice");
    assert.equal(restarted.tripped(), undefined);
    assert.ok(log.entries.some((e) => e.event === "KILL_SWITCH_TRIPPED"));
    assert.ok(log.entries.some((e) => e.event === "KILL_SWITCH_REARMED"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tripped marker refuses to start and never acquires the lease", async () => {
  const dir = tempDir();
  try {
    const file = join(dir, "KILLED");
    writeFileSync(file, `${JSON.stringify({ code: "risk", detail: "model breach", at: 1 })}\n`);
    let runs = 0;
    let acquires = 0;
    const code = await runAgentd(
      ["--once", "--tasks", "fake"],
      {
        AGENT_MODE: "dry-run",
        AGENT_STATE_PATH: join(dir, "state.json"),
        AGENT_KILL_FILE: file,
        AGENT_LEASE: "none",
      },
      {
        handleSignals: false,
        log: memoryLogger(),
        state: new MemoryStateStore(),
        lease: {
          acquire: async () => void acquires++,
          release: async () => {},
        },
        taskFactories: {
          fake: async () => ({
            name: "fake",
            intervalMs: 1,
            run: async () => void runs++,
          }),
        },
      },
    );
    assert.equal(code, 3);
    assert.equal(runs, 0);
    assert.equal(acquires, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("external source: transient reasons refuse sends without persisting, permanent ones trip (#487)", async () => {
  const dir = tempDir();
  try {
    const file = join(dir, "KILLED");
    const state = new MemoryStateStore();
    const log = memoryLogger();
    let ext: KillReason | undefined = { code: "external", detail: "timed backend pause", at: 1, transient: true };
    const ks = new KillSwitch({ state, file, log, external: { check: async () => ext } });

    const transient = await ks.check();
    assert.equal(transient?.code, "external");
    assert.equal(transient?.transient, true);
    assert.equal(ks.tripped(), undefined, "transient reasons leave no marker");
    assert.equal(existsSync(file), false);

    ext = { code: "external", detail: "backend paused ALL", at: 2 };
    const permanent = await ks.check();
    assert.equal(permanent?.code, "external");
    assert.equal(ks.tripped()?.detail, "backend paused ALL", "permanent external pauses persist like operator kills");
    assert.ok(existsSync(file));

    // A fresh switch sees the persisted external reason without the source.
    const restarted = new KillSwitch({ state: new MemoryStateStore(), file, log });
    assert.equal(restarted.tripped()?.code, "external");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rearm refuses while the external source still reports a pause (#487)", async () => {
  const dir = tempDir();
  try {
    const file = join(dir, "KILLED");
    const log = memoryLogger();
    let paused = true;
    const ks = new KillSwitch({
      state: new MemoryStateStore(),
      file,
      log,
      external: {
        check: async () =>
          paused ? { code: "external" as const, detail: "backend paused TRADER", at: 1 } : undefined,
      },
    });
    await assert.rejects(ks.rearm("alice"), /still paused/);
    paused = false;
    await ks.rearm("alice");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
