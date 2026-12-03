/**
 * Runs the billing close on its own, so nobody has to remember to.
 *
 * Every `intervalMs` (and once at start), for one Hub:
 *   - closes every finished month that has no `BillingCycleClose` yet, oldest first;
 *   - retries the charge for every closed month that has no `ChargeSubmitted` yet.
 * The first month considered is the month the Hub record was created, and never more than
 * `maxCatchUpMonths` back. So a Hub that was switched off over a month boundary catches up when it
 * starts again, and a failed charge is retried on every run until it goes through.
 *
 * It is safe to run as often as you like: `closeCycle` closes a month once and charges it once.
 *
 * One limit: whether a month is billed is decided by the Hub's status when the close runs, not its
 * status during that month. A Hub that was active all month but is suspended before the close runs
 * is not billed for that month.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { HubDb } from "../db/client.js";
import { billingEvents, hubs } from "../db/schema.js";
import { closeCycle, monthBounds, type BillingMonth, type CloseCycleResult, type PaymentProcessor } from "./cycle.js";

const monthOf = (d: Date): BillingMonth => d.toISOString().slice(0, 7);
const nextMonth = (m: BillingMonth): BillingMonth => monthOf(monthBounds(m).end);

/**
 * Which months to run `closeCycle` for, oldest first. Pure.
 * A month is due when it has ended, is not before the Hub was created, is within `maxCatchUpMonths`,
 * and is not both closed and charged.
 */
export function monthsDue(opts: {
  createdAt: string;
  closed: ReadonlySet<BillingMonth>;
  charged: ReadonlySet<BillingMonth>;
  now: Date;
  maxCatchUpMonths: number;
}): BillingMonth[] {
  const current = monthOf(opts.now);
  let earliest = monthOf(new Date(opts.createdAt));
  const floor = monthOf(new Date(Date.UTC(opts.now.getUTCFullYear(), opts.now.getUTCMonth() - opts.maxCatchUpMonths, 1)));
  if (earliest < floor) earliest = floor;

  const due: BillingMonth[] = [];
  for (let m = earliest; m < current; m = nextMonth(m)) {
    if (!(opts.closed.has(m) && opts.charged.has(m))) due.push(m);
  }
  return due;
}

export type BillingSchedulerOptions = {
  hubId: string;
  paymentProcessor: PaymentProcessor;
  /** How often to check. Default one hour: a month closes within an hour of ending. */
  intervalMs?: number;
  /** Do not go further back than this. Default 24. */
  maxCatchUpMonths?: number;
  /** Told about every month it ran. */
  onResult?: (month: BillingMonth, result: CloseCycleResult) => void;
  /** Told about anything that went wrong. The scheduler keeps going. */
  onError?: (error: unknown) => void;
  now?: () => Date;
};

export type BillingScheduler = {
  /** Run once now. Waits for a run already in progress, then runs again. */
  runNow(): Promise<void>;
  stop(): void;
};

export function startBillingScheduler(db: HubDb, options: BillingSchedulerOptions): BillingScheduler {
  const intervalMs = options.intervalMs ?? 3_600_000;
  const maxCatchUpMonths = options.maxCatchUpMonths ?? 24;
  const now = options.now ?? (() => new Date());
  let stopped = false;
  let current: Promise<void> | null = null;

  const report = (error: unknown) => {
    try { options.onError?.(error); } catch { /* a bad handler must not stop billing */ }
  };

  async function once(): Promise<void> {
    const hub = db.select({ createdAt: hubs.createdAt }).from(hubs).where(eq(hubs.hubId, options.hubId)).get();
    if (!hub) return; // not provisioned yet: nothing to bill

    const rows = db.select({ month: billingEvents.billingMonth, type: billingEvents.eventType }).from(billingEvents)
      .where(and(eq(billingEvents.hubId, options.hubId), inArray(billingEvents.eventType, ["BillingCycleClose", "ChargeSubmitted"])))
      .all();
    const closed = new Set(rows.filter((r) => r.type === "BillingCycleClose").map((r) => r.month));
    const charged = new Set(rows.filter((r) => r.type === "ChargeSubmitted").map((r) => r.month));
    const at = now();

    for (const month of monthsDue({ createdAt: hub.createdAt, closed, charged, now: at, maxCatchUpMonths })) {
      if (stopped) return;
      try {
        const result = await closeCycle(db, options.hubId, month, { paymentProcessor: options.paymentProcessor, now: at });
        try { options.onResult?.(month, result); } catch { /* ignore */ }
      } catch (error) {
        report(error); // one bad month does not stop the others
      }
    }
  }

  function runNow(): Promise<void> {
    if (stopped) return Promise.resolve();
    // Runs never overlap: a new run waits for the one in progress.
    const run = (current ?? Promise.resolve()).then(once).catch(report);
    current = run;
    return run;
  }

  void runNow();
  const timer = setInterval(() => void runNow(), intervalMs);
  timer.unref();

  return {
    runNow,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
