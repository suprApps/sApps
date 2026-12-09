/**
 * Real Estate lease lifecycle — TASK-ERP-040.
 *
 * Pure: no I/O, no clock. Dates are `YYYY-MM-DD` strings; "today" is passed in.
 * The lease terms come from the O2C `Lease` variant (reused, not duplicated).
 * Money is integer minor units (cents of rand).
 *
 * draft -> active -> (renewal stays active) -> expired | terminated
 *
 * shortcut: rent is billed in advance on each monthly anniversary of the start date, with the
 * last period prorated by days; deposits, escalation and ownership/bond tracking are not modelled yet.
 */

import { z } from "zod";
import { LeaseSchema, type Lease } from "../order-to-cash/schemas.js";

export const LEASE_STATUSES = ["draft", "active", "expired", "terminated"] as const;
export type LeaseStatus = (typeof LEASE_STATUSES)[number];

const date = z.string().date();
const minor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const LeaseRecordSchema = z
  .strictObject({
    orderId: z.string().uuid(),
    status: z.enum(LEASE_STATUSES),
    startDate: date,
    endDate: date,
    monthlyRentMinor: minor,
    renewals: z.number().int().nonnegative(),
    terminatedOn: date.optional(),
    terminationReason: z.string().min(1).optional(),
  })
  .superRefine((r, ctx) => {
    if (r.endDate <= r.startDate) {
      ctx.addIssue({ code: "custom", path: ["endDate"], message: "endDate must be after startDate" });
    }
    if ((r.status === "terminated") !== (r.terminatedOn !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["terminatedOn"], message: "terminatedOn is set exactly when status is terminated" });
    }
  });
export type LeaseRecord = z.infer<typeof LeaseRecordSchema>;

export const RenewalInputSchema = z.strictObject({ newEndDate: date, newMonthlyRentMinor: minor.optional() });
export const TerminationInputSchema = z.strictObject({ on: date, reason: z.string().min(1) });

export class LeaseStateError extends Error {
  constructor(public readonly orderId: string, detail: string) {
    super(`LeaseStateError: lease ${orderId} ${detail}`);
    this.name = "LeaseStateError";
  }
}

// ── Date helpers (UTC, no clock) ─────────────────────────────────────────────

const DAY_MS = 86_400_000;
const toMs = (d: string) => Date.parse(`${d}T00:00:00Z`);
const toIso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => toIso(toMs(d) + n * DAY_MS);
const daysBetween = (a: string, b: string) => Math.round((toMs(b) - toMs(a)) / DAY_MS);

/** The date `n` months after `start`, keeping the start's day of month (clamped to month end). */
function addMonths(start: string, n: number): string {
  const [y, m, d] = start.split("-").map(Number) as [number, number, number];
  const total = m - 1 + n;
  const year = y + Math.floor(total / 12);
  const month = total % 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return toIso(Date.UTC(year, month, Math.min(d, last)));
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

/** A `draft` record from a validated O2C Lease order. Throws ZodError. */
export function createLeaseRecord(lease: Lease): LeaseRecord {
  const l = LeaseSchema.parse(lease);
  return LeaseRecordSchema.parse({
    orderId: l.id, status: "draft", startDate: l.leaseStartDate, endDate: l.leaseEndDate,
    monthlyRentMinor: l.monthlyRentZAR, renewals: 0,
  });
}

function assertStatus(r: LeaseRecord, from: LeaseStatus, action: string): void {
  if (r.status !== from) throw new LeaseStateError(r.orderId, `cannot ${action} from status ${r.status}`);
}

/** draft -> active. Not allowed once the lease has already ended. */
export function activateLease(record: LeaseRecord, today: string): LeaseRecord {
  const r = LeaseRecordSchema.parse(record);
  const t = date.parse(today);
  assertStatus(r, "draft", "activate");
  if (t > r.endDate) throw new LeaseStateError(r.orderId, "cannot activate after its end date");
  return { ...r, status: "active" };
}

/** An active lease gets a later end date and, optionally, a new rent. */
export function renewLease(record: LeaseRecord, input: unknown): LeaseRecord {
  const r = LeaseRecordSchema.parse(record);
  const i = RenewalInputSchema.parse(input);
  assertStatus(r, "active", "renew");
  if (i.newEndDate <= r.endDate) throw new LeaseStateError(r.orderId, "renewal must end after the current end date");
  return {
    ...r, endDate: i.newEndDate, monthlyRentMinor: i.newMonthlyRentMinor ?? r.monthlyRentMinor, renewals: r.renewals + 1,
  };
}

/** active -> terminated on a date inside the lease term. Rent stops after that date. */
export function terminateLease(record: LeaseRecord, input: unknown): LeaseRecord {
  const r = LeaseRecordSchema.parse(record);
  const i = TerminationInputSchema.parse(input);
  assertStatus(r, "active", "terminate");
  if (i.on < r.startDate || i.on > r.endDate) {
    throw new LeaseStateError(r.orderId, "termination date must fall within the lease term");
  }
  return { ...r, status: "terminated", terminatedOn: i.on, terminationReason: i.reason };
}

/** active -> expired once `today` is after the end date. */
export function expireLease(record: LeaseRecord, today: string): LeaseRecord {
  const r = LeaseRecordSchema.parse(record);
  const t = date.parse(today);
  assertStatus(r, "active", "expire");
  if (t <= r.endDate) throw new LeaseStateError(r.orderId, "has not reached its end date");
  return { ...r, status: "expired" };
}

// ── Rent schedule and invoicing ──────────────────────────────────────────────

export type RentInstallment = {
  /** 1-based, stable for a given start date. Use it to remember what was invoiced. */
  period: number;
  periodStart: string;
  periodEnd: string;
  /** Rent is due in advance, on the first day of the period. */
  dueDate: string;
  amountMinor: number;
};

/** Monthly rent instalments for a lease. A terminated lease stops at its termination date; a draft has none. */
export function rentSchedule(record: LeaseRecord): RentInstallment[] {
  const r = LeaseRecordSchema.parse(record);
  if (r.status === "draft") return [];
  const last = r.terminatedOn ?? r.endDate;
  const out: RentInstallment[] = [];
  for (let k = 0; ; k++) {
    const periodStart = addMonths(r.startDate, k);
    if (periodStart > last) break;
    const next = addMonths(r.startDate, k + 1);
    const fullEnd = addDays(next, -1);
    const periodEnd = fullEnd > last ? last : fullEnd;
    const amountMinor = periodEnd === fullEnd
      ? r.monthlyRentMinor
      : Math.round((r.monthlyRentMinor * (daysBetween(periodStart, periodEnd) + 1)) / daysBetween(periodStart, next));
    out.push({ period: k + 1, periodStart, periodEnd, dueDate: periodStart, amountMinor });
  }
  return out;
}

/** Instalments due on or before `asOf` that are not in `invoicedPeriods`. */
export function rentInvoicesDue(record: LeaseRecord, asOf: string, invoicedPeriods: readonly number[] = []): RentInstallment[] {
  const a = date.parse(asOf);
  const done = new Set(invoicedPeriods);
  return rentSchedule(record).filter((i) => i.dueDate <= a && !done.has(i.period));
}
