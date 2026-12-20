import assert from "node:assert/strict";
import test from "node:test";
import { DeadlineMissedError, SubmissionScheduler } from "./scheduler.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("submissions on one source serialize; different sources run concurrently", async () => {
  const s = new SubmissionScheduler();
  let inFlight = 0;
  let maxPerSource = 0;
  const seen = new Map<string, number>();
  const run = (source: string, ms: number) =>
    s.run(source, `${source}:${ms}`, {}, async () => {
      inFlight++;
      maxPerSource = Math.max(maxPerSource, inFlight);
      seen.set(source, (seen.get(source) ?? 0) + 1);
      await sleep(ms);
      inFlight--;
    });
  await Promise.all([
    run("a", 20), run("a", 1), run("b", 1), run("b", 1), run("a", 1),
  ]);
  // "a" serialized its three submissions; "b" overlapped with "a".
  assert.equal(maxPerSource, 2);
  assert.equal(seen.get("a"), 3);
  assert.equal(seen.get("b"), 2);
});

test("priority reorders queued work; in-flight is never preempted", async () => {
  const s = new SubmissionScheduler();
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const first = s.run("a", "first", { priority: "normal" }, async () => {
    order.push("first:start");
    await gate;
    order.push("first:end");
  });
  await sleep(1);
  const bg = s.run("a", "bg", { priority: "background" }, async () => void order.push("bg"));
  const normal = s.run("a", "normal", { priority: "normal" }, async () => void order.push("normal"));
  const prot = s.run("a", "prot", { priority: "protective" }, async () => void order.push("prot"));
  release();
  await Promise.all([first, bg, normal, prot]);
  assert.deepEqual(order, ["first:start", "first:end", "prot", "normal", "bg"]);
});

test("expired deadline rejects without calling fn", async () => {
  let now = 1_000;
  const s = new SubmissionScheduler(() => now);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const first = s.run("a", "first", {}, async () => {
    await gate;
  });
  await sleep(1);
  let called = false;
  const late = s.run("a", "late", { deadlineMs: now + 50 }, async () => {
    called = true;
  });
  now += 100; // deadline passes while queued
  release();
  await first;
  await assert.rejects(late, (err: unknown) => {
    assert.ok(err instanceof DeadlineMissedError);
    assert.equal(err.intent, "late");
    assert.equal(err.lateByMs, 50);
    return true;
  });
  assert.equal(called, false);
});

test("deadline checked per head: a fresh submission behind a missed one still runs", async () => {
  let now = 0;
  const s = new SubmissionScheduler(() => now);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const first = s.run("a", "first", {}, async () => {
    await gate;
  });
  await sleep(1);
  const missed = s.run("a", "missed", { deadlineMs: 10 }, async () => {});
  const fresh = s.run("a", "fresh", { deadlineMs: 10_000 }, async () => "ok");
  now = 100;
  release();
  await first;
  await assert.rejects(missed, DeadlineMissedError);
  assert.equal(await fresh, "ok");
});

test("drain rejects every queued submission but lets running ones finish", async () => {
  const s = new SubmissionScheduler();
  let releaseA!: () => void;
  let releaseB!: () => void;
  const gateA = new Promise<void>((r) => (releaseA = r));
  const gateB = new Promise<void>((r) => (releaseB = r));
  let doneA = false;
  let doneB = false;
  const runningA = s.run("a", "running-a", {}, async () => {
    await gateA;
    doneA = true;
  });
  const runningB = s.run("b", "running-b", {}, async () => {
    await gateB;
    doneB = true;
  });
  await sleep(1);
  const queued = s.run("a", "queued", {}, async () => "never");
  const otherLane = s.run("b", "other", {}, async () => "never");
  s.drain(new Error("shutdown"));
  releaseA();
  releaseB();
  await runningA;
  await runningB;
  await assert.rejects(queued, /shutdown/);
  await assert.rejects(otherLane, /shutdown/);
  assert.equal(doneA, true);
  assert.equal(doneB, true);
});

test("queued() counts waiting submissions per source", async () => {
  const s = new SubmissionScheduler();
  let releaseA!: () => void;
  let releaseB!: () => void;
  const gateA = new Promise<void>((r) => (releaseA = r));
  const gateB = new Promise<void>((r) => (releaseB = r));
  const runningA = s.run("a", "r", {}, async () => {
    await gateA;
  });
  const runningB = s.run("b", "rb", {}, async () => {
    await gateB;
  });
  await sleep(1);
  const q1 = s.run("a", "q1", {}, async () => {});
  const q2 = s.run("b", "q2", {}, async () => {});
  assert.equal(s.queued("a"), 1);
  assert.equal(s.queued("b"), 1);
  assert.equal(s.queued(), 2);
  releaseA();
  releaseB();
  await Promise.all([runningA, runningB, q1, q2]);
  assert.equal(s.queued(), 0);
});
