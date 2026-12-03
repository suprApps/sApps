/**
 * Billing cycle close: TASK-TEN-020, REQ-TEN-013, REQ-TEN-020..022.
 *
 * A billing cycle is a calendar month in UTC ("YYYY-MM"). Closing it:
 *   1. counts the seats the Hub occupied in that month (see `seatsOccupiedInMonth`),
 *   2. prices them: ceil(seats / 5) blocks x R100,
 *   3. appends a `BillingCycleClose` event to billing_events,
 *   4. sends the charge to the payment processor, and appends `ChargeSubmitted` or `ChargeFailed`.
 *
 * Seat release: a user deactivated during a month keeps the seat, and is billed, for that whole month.
 * The seat is free from the first day of the next month. Nothing is written to release it: the seat
 * count in seats/service.ts already counts by month, so closing a month and moving into the next one
 * is what releases it. Reactivating a user in a new month is a new seat.
 *
 * Safe to run again: a month is closed once (a unique index stops a second `BillingCycleClose`) and
 * charged successfully at most once. Running again after a failed charge retries the charge only.
 * The processor gets the close event's id as an idempotency key, so a retry after a lost answer is
 * one charge, not two.
 *
 * Nothing here knows about agents, models or tokens (REQ-TEN-021).
 */
import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { HubDb } from "../db/client.js";
import { billingEvents, hubUsers, hubs } from "../db/schema.js";
import { HubNotFound } from "../lifecycle/persistence.js";
import { seatBlocksBilled, monthlyChargeZAR } from "./seats.js";

export type BillingMonth = string; // "YYYY-MM"

export type ChargeRequest = {
  /** Use as the processor's idempotency key: the same key is never charged twice. */
  idempotencyKey: string;
  hubId: string;
  billingMonth: BillingMonth;
  /** Whole rands. */
  amountZAR: number;
  seatBlocksBilled: number;
};

/** The external payment processor. Stubbed until one is wired in. */
export interface PaymentProcessor {
  charge(request: ChargeRequest): Promise<void>;
}

/** Records what it was asked to charge and charges nothing. */
export function createStubPaymentProcessor(): PaymentProcessor & { readonly charges: ChargeRequest[] } {
  const charges: ChargeRequest[] = [];
  return {
    charges,
    async charge(request) {
      charges.push({ ...request });
    },
  };
}

export class InvalidBillingMonth extends Error {
  constructor(month: string) {
    super(`InvalidBillingMonth: '${month}' is not YYYY-MM`);
    this.name = "InvalidBillingMonth";
  }
}

export class BillingCycleNotOver extends Error {
  constructor(public readonly billingMonth: BillingMonth) {
    super(`BillingCycleNotOver: ${billingMonth} has not ended yet`);
    this.name = "BillingCycleNotOver";
  }
}

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** Start of the month and start of the next one, both UTC. */
export function monthBounds(month: BillingMonth): { start: Date; end: Date } {
  const m = MONTH.exec(month);
  if (!m) throw new InvalidBillingMonth(month);
  const year = Number(m[1]);
  const index = Number(m[2]) - 1;
  return { start: new Date(Date.UTC(year, index, 1)), end: new Date(Date.UTC(year, index + 1, 1)) };
}

/** The month before the one `now` falls in: the cycle to close at the start of a month. */
export function previousBillingMonth(now: Date): BillingMonth {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return d.toISOString().slice(0, 7);
}

type SeatRow = { addedAt: string; status: string; deactivatedAt: string | null };

/**
 * Seats a Hub occupied in a month. Pure.
 * A user counts when they were added before the month ended, and were not deactivated before it began.
 * So: active all month, added during it, or deactivated during it (the seat is kept until the month ends).
 * A user deactivated in an earlier month does not count: that seat was released at the start of this one.
 */
export function seatsOccupiedInMonth(users: readonly SeatRow[], month: BillingMonth): number {
  const { start, end } = monthBounds(month);
  return users.filter((u) => {
    if (Date.parse(u.addedAt) >= end.getTime()) return false;
    if (u.status === "deactivated" && u.deactivatedAt !== null && Date.parse(u.deactivatedAt) < start.getTime()) return false;
    return true;
  }).length;
}

export type CloseCycleDeps = {
  paymentProcessor: PaymentProcessor;
  now?: Date;
  newId?: () => string;
};

export type CycleCloseEvent = {
  eventId: string;
  hubId: string;
  billingMonth: BillingMonth;
  activeSeatsAtEvent: number;
  seatBlocksBilled: number;
  seatBlocksPurchased: number;
  amountZAR: number;
  timestamp: string;
};

export type CloseCycleResult =
  | { outcome: "not-billable"; hubStatus: string }
  | { outcome: "charged" | "already-charged" | "charge-failed"; event: CycleCloseEvent; error?: unknown };

/**
 * Close a finished month for one Hub. See the file comment for the rules.
 * Only an `active` Hub is billed: draft has not started billing, suspended has billing paused, and
 * terminated has stopped. Those return `not-billable` and write nothing.
 */
export async function closeCycle(db: HubDb, hubId: string, billingMonth: BillingMonth, deps: CloseCycleDeps): Promise<CloseCycleResult> {
  const now = deps.now ?? new Date();
  const newId = deps.newId ?? randomUUID;
  const { end } = monthBounds(billingMonth);
  if (now.getTime() < end.getTime()) throw new BillingCycleNotOver(billingMonth);

  // Steps 1-3 in one transaction: the count, the price and the event agree.
  const closed = db.transaction((tx) => {
    const hub = tx.select().from(hubs).where(eq(hubs.hubId, hubId)).get();
    if (!hub) throw new HubNotFound(hubId);

    const existing = tx.select().from(billingEvents)
      .where(and(eq(billingEvents.hubId, hubId), eq(billingEvents.billingMonth, billingMonth), eq(billingEvents.eventType, "BillingCycleClose")))
      .get();
    if (existing) return { event: existing, created: false as const };

    if (hub.status !== "active") return { notBillable: hub.status };

    const users = tx.select({ addedAt: hubUsers.addedAt, status: hubUsers.status, deactivatedAt: hubUsers.deactivatedAt })
      .from(hubUsers).where(eq(hubUsers.hubId, hubId)).all();
    const seats = seatsOccupiedInMonth(users, billingMonth);
    const row = {
      id: newId(),
      hubId,
      eventType: "BillingCycleClose",
      activeSeatCount: seats,
      seatBlocksBilled: seatBlocksBilled(seats),
      seatBlocksPurchased: hub.seatBlocksPurchased,
      chargeZAR: monthlyChargeZAR(seats),
      billingMonth,
      createdAt: now.toISOString(),
    };
    tx.insert(billingEvents).values(row).run();
    return { event: row, created: true as const };
  });

  if ("notBillable" in closed) return { outcome: "not-billable", hubStatus: String(closed.notBillable) };

  const e = closed.event;
  const event: CycleCloseEvent = {
    eventId: e.id, hubId: e.hubId, billingMonth: e.billingMonth, activeSeatsAtEvent: e.activeSeatCount,
    seatBlocksBilled: e.seatBlocksBilled, seatBlocksPurchased: e.seatBlocksPurchased, amountZAR: e.chargeZAR, timestamp: e.createdAt,
  };

  const charged = db.select({ id: billingEvents.id }).from(billingEvents)
    .where(and(eq(billingEvents.hubId, hubId), eq(billingEvents.billingMonth, billingMonth), eq(billingEvents.eventType, "ChargeSubmitted")))
    .get();
  if (charged) return { outcome: "already-charged", event };

  // Step 4. Outside the transaction: a slow processor must not hold the database.
  const record = (eventType: "ChargeSubmitted" | "ChargeFailed") =>
    db.insert(billingEvents).values({
      id: newId(), hubId, eventType, activeSeatCount: e.activeSeatCount, seatBlocksBilled: e.seatBlocksBilled,
      seatBlocksPurchased: e.seatBlocksPurchased, chargeZAR: e.chargeZAR, billingMonth, createdAt: (deps.now ?? new Date()).toISOString(),
    }).run();

  try {
    await deps.paymentProcessor.charge({
      idempotencyKey: e.id, hubId, billingMonth, amountZAR: e.chargeZAR, seatBlocksBilled: e.seatBlocksBilled,
    });
  } catch (error) {
    record("ChargeFailed");
    return { outcome: "charge-failed", event, error };
  }
  try {
    record("ChargeSubmitted");
  } catch (error) {
    // A second run got there first (the unique index): the charge is recorded once either way.
    if (!/UNIQUE/i.test(String((error as Error)?.message))) throw error;
    return { outcome: "already-charged", event };
  }
  return { outcome: "charged", event };
}
