// TASK-ERP-040 — Real Estate lease lifecycle and rent schedule
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { createSalesOrder } from "../src/order-to-cash/rules.js";
import type { Lease } from "../src/order-to-cash/schemas.js";
import {
  activateLease, createLeaseRecord, expireLease, LeaseRecordSchema, LeaseStateError, renewLease,
  rentInvoicesDue, rentSchedule, terminateLease, LEASE_STATUSES,
} from "../src/real-estate/index.js";

const NOW = new Date("2026-12-01T10:00:00.000Z");
const RENT = 850_000;

const leaseOrder = (start = "2027-01-01", end = "2027-12-31"): Lease =>
  createSalesOrder({
    id: randomUUID(), hubId: "h1", customerRef: "tenant-1", currency: "ZAR",
    lines: [{ id: randomUUID(), sku: "UNIT-1", description: "Unit 1", quantity: 1, unitPriceMinor: RENT }],
    lease: { leaseStartDate: start, leaseEndDate: end, monthlyRentZAR: RENT }, now: NOW,
  }) as Lease;

const draft = (start?: string, end?: string) => createLeaseRecord(leaseOrder(start, end));
const active = (start?: string, end?: string) => activateLease(draft(start, end), "2027-01-01");

describe("lease record", () => {
  it("creates a draft from an O2C Lease order", () => {
    const o = leaseOrder();
    const r = createLeaseRecord(o);
    expect(r).toMatchObject({ orderId: o.id, status: "draft", startDate: "2027-01-01", endDate: "2027-12-31", monthlyRentMinor: RENT, renewals: 0 });
  });

  it("rejects an invalid lease order", () => {
    expect(() => createLeaseRecord({ ...leaseOrder(), currency: "USD" })).toThrow();
    expect(() => createLeaseRecord({ ...leaseOrder(), leaseEndDate: "2026-01-01" })).toThrow();
  });

  it("rejects invalid records", () => {
    const r = draft();
    expect(LEASE_STATUSES).toContain(r.status);
    expect(LeaseRecordSchema.safeParse({ ...r, endDate: r.startDate }).success).toBe(false);
    expect(LeaseRecordSchema.safeParse({ ...r, status: "terminated" }).success).toBe(false);
    expect(LeaseRecordSchema.safeParse({ ...r, terminatedOn: "2027-02-01" }).success).toBe(false);
    expect(LeaseRecordSchema.safeParse({ ...r, monthlyRentMinor: -1 }).success).toBe(false);
    expect(LeaseRecordSchema.safeParse({ ...r, extra: 1 }).success).toBe(false);
  });
});

describe("activate", () => {
  it("moves draft to active", () => expect(activateLease(draft(), "2026-12-15").status).toBe("active"));
  it("refuses a non-draft lease", () => expect(() => activateLease(active(), "2027-01-02")).toThrow(LeaseStateError));
  it("refuses activation after the end date", () => expect(() => activateLease(draft(), "2028-01-01")).toThrow(/after its end date/));
  it("refuses a bad date", () => expect(() => activateLease(draft(), "tomorrow")).toThrow());
});

describe("renew", () => {
  it("extends the end date and keeps rent", () => {
    const r = renewLease(active(), { newEndDate: "2028-12-31" });
    expect(r).toMatchObject({ endDate: "2028-12-31", monthlyRentMinor: RENT, renewals: 1, status: "active" });
  });
  it("can change the rent", () => {
    expect(renewLease(active(), { newEndDate: "2028-12-31", newMonthlyRentMinor: 900_000 }).monthlyRentMinor).toBe(900_000);
  });
  it("refuses an end date that is not later", () => {
    expect(() => renewLease(active(), { newEndDate: "2027-12-31" })).toThrow(LeaseStateError);
  });
  it("refuses a draft lease", () => expect(() => renewLease(draft(), { newEndDate: "2029-01-01" })).toThrow(/cannot renew/));
  it("refuses bad input", () => {
    expect(() => renewLease(active(), { newEndDate: "nope" })).toThrow();
    expect(() => renewLease(active(), { newEndDate: "2029-01-01", newMonthlyRentMinor: 1.5 })).toThrow();
    expect(() => renewLease(active(), { newEndDate: "2029-01-01", other: 1 })).toThrow();
  });
});

describe("terminate and expire", () => {
  it("terminates inside the term", () => {
    const r = terminateLease(active(), { on: "2027-06-30", reason: "tenant request" });
    expect(r).toMatchObject({ status: "terminated", terminatedOn: "2027-06-30", terminationReason: "tenant request" });
  });
  it("refuses a date outside the term", () => {
    expect(() => terminateLease(active(), { on: "2026-12-31", reason: "x" })).toThrow(LeaseStateError);
    expect(() => terminateLease(active(), { on: "2028-01-01", reason: "x" })).toThrow(LeaseStateError);
  });
  it("refuses a draft lease or a missing reason", () => {
    expect(() => terminateLease(draft(), { on: "2027-02-01", reason: "x" })).toThrow(/cannot terminate/);
    expect(() => terminateLease(active(), { on: "2027-02-01", reason: "" })).toThrow();
  });
  it("expires only after the end date", () => {
    expect(expireLease(active(), "2028-01-01").status).toBe("expired");
    expect(() => expireLease(active(), "2027-12-31")).toThrow(/not reached/);
    expect(() => expireLease(draft(), "2028-01-01")).toThrow(LeaseStateError);
  });
  it("cannot renew a terminated or expired lease", () => {
    const t = terminateLease(active(), { on: "2027-06-30", reason: "x" });
    expect(() => renewLease(t, { newEndDate: "2029-01-01" })).toThrow(LeaseStateError);
    expect(() => renewLease(expireLease(active(), "2028-01-01"), { newEndDate: "2029-01-01" })).toThrow(LeaseStateError);
  });
});

describe("rent schedule", () => {
  it("has no instalments for a draft", () => expect(rentSchedule(draft())).toEqual([]));

  it("bills twelve full months for a calendar year", () => {
    const s = rentSchedule(active());
    expect(s).toHaveLength(12);
    expect(s[0]).toEqual({ period: 1, periodStart: "2027-01-01", periodEnd: "2027-01-31", dueDate: "2027-01-01", amountMinor: RENT });
    expect(s[11]).toMatchObject({ periodStart: "2027-12-01", periodEnd: "2027-12-31", amountMinor: RENT });
  });

  it("prorates a last partial month by days", () => {
    const s = rentSchedule(active("2027-01-01", "2027-03-15"));
    expect(s.map((i) => i.amountMinor)).toEqual([RENT, RENT, Math.round((RENT * 15) / 31)]);
    expect(s[2]).toMatchObject({ periodStart: "2027-03-01", periodEnd: "2027-03-15" });
  });

  it("keeps the start day and clamps at month end", () => {
    const s = rentSchedule(activateLease(draft("2027-01-31", "2027-04-30"), "2027-01-31"));
    expect(s.map((i) => i.dueDate)).toEqual(["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30"]);
    expect(s[0]?.periodEnd).toBe("2027-02-27");
  });

  it("rolls over the year", () => {
    const s = rentSchedule(activateLease(draft("2026-11-15", "2027-02-14"), "2026-11-15"));
    expect(s.map((i) => i.dueDate)).toEqual(["2026-11-15", "2026-12-15", "2027-01-15"]);
  });

  it("stops at the termination date", () => {
    const t = terminateLease(active(), { on: "2027-02-14", reason: "x" });
    const s = rentSchedule(t);
    expect(s).toHaveLength(2);
    expect(s[1]).toMatchObject({ periodEnd: "2027-02-14", amountMinor: Math.round((RENT * 14) / 28) });
  });

  it("grows after a renewal", () => {
    expect(rentSchedule(renewLease(active(), { newEndDate: "2028-12-31" }))).toHaveLength(24);
  });
});

describe("rent invoicing", () => {
  it("returns instalments due as of a date", () => {
    expect(rentInvoicesDue(active(), "2027-03-10").map((i) => i.period)).toEqual([1, 2, 3]);
  });
  it("skips periods already invoiced", () => {
    expect(rentInvoicesDue(active(), "2027-03-10", [1, 2]).map((i) => i.period)).toEqual([3]);
  });
  it("returns nothing before the first due date, or for a draft", () => {
    expect(rentInvoicesDue(active(), "2026-12-31")).toEqual([]);
    expect(rentInvoicesDue(draft(), "2027-06-01")).toEqual([]);
  });
  it("rejects a bad date", () => expect(() => rentInvoicesDue(active(), "x")).toThrow());
});
