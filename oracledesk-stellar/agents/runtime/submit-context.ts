/**
 * Async-local submission scope (#479). `Runtime.submit` runs each
 * submission inside `submitScope.run(...)`, so the live-mode adapter can
 * prove a send happened inside a scheduled submission — and on the right
 * source-account lane — instead of racing the shared sequence number from
 * an unstructured call site (e.g. `inventoryTick`'s direct `publishTrace`).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ActionClass } from "../stellar/fees.js";

export interface SubmitScope {
  intent: string;
  source: string;
  task: string;
  /** Fee class override for the whole submission (#479 protective class). */
  actionClass?: ActionClass;
}

export const submitScope = new AsyncLocalStorage<SubmitScope>();

export class OutsideSubmitError extends Error {
  constructor(method: string) {
    super(`${method}: live send outside Runtime.submit`);
    this.name = "OutsideSubmitError";
  }
}

/** Current submission scope, if any. */
export function currentSubmitScope(): SubmitScope | undefined {
  return submitScope.getStore();
}

export function assertInSubmit(method: string): void {
  if (!submitScope.getStore()) throw new OutsideSubmitError(method);
}
