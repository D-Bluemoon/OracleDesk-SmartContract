import type { StateStore } from "../runtime/state.js";
import { NotSubmittedError } from "./errors.js";
import type { ActionClass } from "./fees.js";

export const FEES_NS = "fees.daily";

export interface FeeReservation {
  day: number;
  actionClass: ActionClass;
  reserved: bigint;
  charged?: bigint;
  status: "reserved" | "settled" | "uncertain";
}

export function budgetDay(nowUnix: number): number {
  return Math.floor(nowUnix / 86_400);
}

export class FeeBudget {
  constructor(
    private readonly state: StateStore,
    private readonly limits: Record<ActionClass, bigint>,
    private readonly nowUnix: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  used(actionClass: ActionClass, day = budgetDay(this.nowUnix())): bigint {
    let total = 0n;
    for (const [, reservation] of this.state.entries<FeeReservation>(FEES_NS)) {
      if (reservation.day === day && reservation.actionClass === actionClass) {
        total += reservation.charged ?? reservation.reserved;
      }
    }
    return total;
  }

  check(actionClass: ActionClass, worstCase: bigint): void {
    if (this.used(actionClass) + worstCase > this.limits[actionClass]) {
      throw new NotSubmittedError(`fee cap: daily ${actionClass} budget ${this.limits[actionClass]} exhausted`);
    }
  }

  async reserve(actionClass: ActionClass, id: string, amount: bigint): Promise<void> {
    this.check(actionClass, amount);
    this.state.set<FeeReservation>(FEES_NS, id, {
      day: budgetDay(this.nowUnix()),
      actionClass,
      reserved: amount,
      status: "reserved",
    });
    await this.state.flush();
  }

  settle(id: string, charged: bigint): void {
    const reservation = this.find(id);
    if (!reservation) return;
    this.state.set<FeeReservation>(FEES_NS, id, {
      ...reservation,
      charged,
      status: "settled",
    });
    void this.state.flush();
  }

  markUncertain(id: string): void {
    const reservation = this.find(id);
    if (!reservation) return;
    this.state.set<FeeReservation>(FEES_NS, id, { ...reservation, status: "uncertain" });
    void this.state.flush();
  }

  release(id: string): void {
    this.state.delete(FEES_NS, id);
    void this.state.flush();
  }

  prune(keepDays = 2): void {
    const cutoff = budgetDay(this.nowUnix()) - keepDays;
    for (const [id, reservation] of this.state.entries<FeeReservation>(FEES_NS)) {
      if (reservation.day < cutoff) this.state.delete(FEES_NS, id);
    }
  }

  private find(id: string): FeeReservation | undefined {
    return this.state.get<FeeReservation>(FEES_NS, id);
  }
}
