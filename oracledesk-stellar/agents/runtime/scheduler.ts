/**
 * Deadline-aware submission scheduler (#479). Replaces the single global
 * FIFO mutex: submissions are serialized per *source account* (one
 * in-flight sequence number each) while different accounts run
 * concurrently. Within a lane, queued work is ordered by priority
 * (protective > trade > normal > background), then earliest deadline,
 * then FIFO. A submission whose `deadlineMs` has passed by the time it
 * reaches the head of its lane is rejected with `DeadlineMissedError`
 * without calling `fn`.
 *
 * Priorities only reorder *queued* work: a submission already polling on
 * the network is always awaited, and a protective call still waits behind
 * an in-flight trade on the same source account.
 */
import type { ActionClass } from "../stellar/fees.js";

export type Priority = "protective" | "trade" | "normal" | "background";

const RANK: Record<Priority, number> = {
  protective: 0,
  trade: 1,
  normal: 2,
  background: 3,
};

export interface SubmitOptions {
  priority?: Priority;
  /** Host-clock ms deadline; checked when the submission reaches the lane head. */
  deadlineMs?: number;
  /** Source account lane key; defaults handled by the caller. */
  source?: string;
  /** Fee class override applied inside the submit scope (#479). */
  actionClass?: ActionClass;
}

export class DeadlineMissedError extends Error {
  constructor(
    readonly intent: string,
    readonly lateByMs: number,
  ) {
    super(`${intent}: deadline passed ${lateByMs}ms before it could start`);
    this.name = "DeadlineMissedError";
  }
}

interface Waiter {
  seq: number;
  rank: number;
  deadline: number;
  intent: string;
  start: () => void;
  reject: (e: Error) => void;
}

interface Lane {
  busy: boolean;
  queue: Waiter[];
}

export class SubmissionScheduler {
  private readonly lanes = new Map<string, Lane>();
  private seq = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** Number of submissions queued (not yet started) for `source`, or all lanes. */
  queued(source?: string): number {
    let n = 0;
    for (const [key, lane] of this.lanes) {
      if (source !== undefined && key !== source) continue;
      n += lane.queue.length;
    }
    return n;
  }

  async run<T>(
    source: string,
    intent: string,
    o: SubmitOptions,
    fn: () => Promise<T>,
  ): Promise<T> {
    const lane = this.lane(source);
    return new Promise<T>((resolve, reject) => {
      const waiter: Waiter = {
        seq: this.seq++,
        rank: RANK[o.priority ?? "normal"],
        deadline: o.deadlineMs ?? Number.POSITIVE_INFINITY,
        intent,
        start: () => {
          void (async () => {
            try {
              resolve(await fn());
            } catch (err) {
              reject(err as Error);
            } finally {
              this.release(source);
            }
          })();
        },
        reject,
      };
      lane.queue.push(waiter);
      lane.queue.sort(
        (a, b) => a.rank - b.rank || a.deadline - b.deadline || a.seq - b.seq,
      );
      this.pump(source);
    });
  }

  /** Rejects every queued (not running) waiter; used by shutdown. */
  drain(err: Error): void {
    for (const [source, lane] of this.lanes) {
      for (const w of lane.queue.splice(0)) w.reject(err);
      this.dropIfIdle(source);
    }
  }

  private lane(source: string): Lane {
    let lane = this.lanes.get(source);
    if (!lane) this.lanes.set(source, (lane = { busy: false, queue: [] }));
    return lane;
  }

  private pump(source: string): void {
    const lane = this.lanes.get(source);
    if (!lane || lane.busy || lane.queue.length === 0) return;
    const head = lane.queue[0]!;
    const lateBy = this.now() - head.deadline;
    if (lateBy > 0) {
      lane.queue.shift();
      head.reject(new DeadlineMissedError(head.intent, lateBy));
      this.pump(source);
      return;
    }
    lane.queue.shift();
    lane.busy = true;
    head.start();
  }

  private release(source: string): void {
    const lane = this.lanes.get(source);
    if (!lane) return;
    lane.busy = false;
    this.pump(source);
    this.dropIfIdle(source);
  }

  private dropIfIdle(source: string): void {
    const lane = this.lanes.get(source);
    if (lane && !lane.busy && lane.queue.length === 0) this.lanes.delete(source);
  }
}
