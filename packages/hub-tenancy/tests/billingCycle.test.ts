// TASK-TEN-020: closing a billing month.
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import fc from "fast-check";
import { createHubDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { billingEvents, hubs, hubUsers } from "../src/db/schema.js";
import { createHub } from "../src/lifecycle/provisioning.js";
import { transitionHubStatus } from "../src/lifecycle/persistence.js";
import { inviteUser, deactivateUser, getActiveCount } from "../src/seats/service.js";
import {
  closeCycle, seatsOccupiedInMonth, monthBounds, previousBillingMonth, createStubPaymentProcessor,
  BillingCycleNotOver, InvalidBillingMonth, type PaymentProcessor, type ChargeRequest,
} from "../src/billing/cycle.js";
import { generateKeyPair, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";

const did = () => publicKeyToDID(generateKeyPair().publicKey);
const NOV = "2026-11";
const DEC_1 = new Date("2026-12-01T00:00:00.000Z");
const DEC_2 = new Date("2026-12-02T08:00:00.000Z");

function setup(status: "draft" | "active" | "suspended" | "terminated" = "active", blocks = 2) {
  const db = createHubDb(":memory:");
  runMigrations(db);
  const hub = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid: () => ({ did: did() }) });
  db.update(hubs).set({ seatBlocksPurchased: blocks }).run();
  const path = { draft: [], active: ["active"], suspended: ["active", "suspended"], terminated: ["active", "terminated"] }[status] as Array<"active" | "suspended" | "terminated">;
  for (const next of path) transitionHubStatus(db, hub.hubId, next, new Date("2026-10-01T00:00:00.000Z"));
  return { db, hubId: hub.hubId };
}
/** Put a user on the roster with exact dates. */
function user(db: ReturnType<typeof setup>["db"], hubId: string, addedAt: string, deactivatedAt: string | null = null) {
  db.insert(hubUsers).values({
    did: did(), hubId, name: "U", role: "staff", status: deactivatedAt ? "deactivated" : "active", addedAt, deactivatedAt,
  }).run();
}
const events = (db: ReturnType<typeof setup>["db"], hubId: string) =>
  db.select().from(billingEvents).where(eq(billingEvents.hubId, hubId)).all().sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.eventType.localeCompare(b.eventType));
const stub = () => createStubPaymentProcessor();

describe("month arithmetic", () => {
  it("bounds are UTC month starts, including December into January", () => {
    expect(monthBounds("2026-11")).toEqual({ start: new Date("2026-11-01T00:00:00.000Z"), end: new Date("2026-12-01T00:00:00.000Z") });
    expect(monthBounds("2026-12").end).toEqual(new Date("2027-01-01T00:00:00.000Z"));
    expect(monthBounds("2028-02").end).toEqual(new Date("2028-03-01T00:00:00.000Z"));
  });

  it("rejects anything that is not YYYY-MM", () => {
    for (const bad of ["2026-13", "2026-00", "2026-1", "26-11", "November", "", "2026-11-01"]) expect(() => monthBounds(bad), bad).toThrow(InvalidBillingMonth);
  });

  it("the cycle to close is the month before now", () => {
    expect(previousBillingMonth(DEC_2)).toBe("2026-11");
    expect(previousBillingMonth(new Date("2027-01-15T00:00:00.000Z"))).toBe("2026-12");
  });
});

describe("seats occupied in a month (pure)", () => {
  const u = (addedAt: string, deactivatedAt: string | null = null) => ({ addedAt, status: deactivatedAt ? "deactivated" : "active", deactivatedAt });

  it("counts users who were active, added, or deactivated during the month", () => {
    expect(seatsOccupiedInMonth([
      u("2026-01-01T00:00:00.000Z"),                               // active all month
      u("2026-11-20T00:00:00.000Z"),                               // added during it
      u("2026-03-01T00:00:00.000Z", "2026-11-15T00:00:00.000Z"),   // deactivated during it: keeps the seat
      u("2026-11-03T00:00:00.000Z", "2026-11-04T00:00:00.000Z"),   // added and gone within the month: still a seat
    ], NOV)).toBe(4);
  });

  it("leaves out users deactivated before the month, and users added after it", () => {
    expect(seatsOccupiedInMonth([
      u("2026-01-01T00:00:00.000Z", "2026-10-31T23:59:59.999Z"),   // released at the start of November
      u("2026-12-01T00:00:00.000Z"),                               // joined in December
    ], NOV)).toBe(0);
  });

  it("the exact boundaries: deactivated at 00:00 on the 1st counts, added at 00:00 on the next 1st does not", () => {
    expect(seatsOccupiedInMonth([u("2026-01-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z")], NOV)).toBe(1);
    expect(seatsOccupiedInMonth([u("2026-12-01T00:00:00.000Z")], NOV)).toBe(0);
  });

  it("fuzz: never more than the users, and a user deactivated in the month is counted that month and not the next", () => {
    const day = fc.integer({ min: Date.UTC(2026, 8, 1), max: Date.UTC(2027, 1, 28) }).map((t) => new Date(t).toISOString());
    fc.assert(fc.property(fc.array(fc.tuple(day, fc.option(day, { nil: null })), { maxLength: 20 }), (rows) => {
      const users = rows.map(([a, d]) => (d && d > a ? u(a, d) : u(a)));
      const nov = seatsOccupiedInMonth(users, NOV);
      const novDeact = users.filter((x) => x.deactivatedAt && x.deactivatedAt.startsWith(NOV) && x.addedAt < "2026-12").length;
      const decHasThem = seatsOccupiedInMonth(users.filter((x) => x.deactivatedAt?.startsWith(NOV)), "2026-12");
      return nov <= users.length && nov >= novDeact && decHasThem === 0;
    }), { numRuns: 500 });
  });
});

describe("closing a month", () => {
  it("6 seats: one BillingCycleClose for 2 blocks, R200, charged once with the event id as idempotency key", async () => {
    const { db, hubId } = setup("active", 2);
    for (let i = 0; i < 6; i++) user(db, hubId, "2026-10-15T00:00:00.000Z");
    const processor = stub();
    const result = await closeCycle(db, hubId, NOV, { paymentProcessor: processor, now: DEC_2 });

    expect(result.outcome).toBe("charged");
    if (result.outcome === "not-billable") throw new Error("unreachable");
    expect(result.event).toMatchObject({ hubId, billingMonth: NOV, activeSeatsAtEvent: 6, seatBlocksBilled: 2, seatBlocksPurchased: 2, amountZAR: 200, timestamp: DEC_2.toISOString() });
    expect(processor.charges).toEqual([{ idempotencyKey: result.event.eventId, hubId, billingMonth: NOV, amountZAR: 200, seatBlocksBilled: 2 }]);
    expect(events(db, hubId).map((e) => e.eventType)).toEqual(["BillingCycleClose", "ChargeSubmitted"]);
  });

  it("the canonical prices: 1, 5, 6, 10, 11 seats", async () => {
    for (const [seats, rand] of [[1, 100], [5, 100], [6, 200], [10, 200], [11, 300]] as const) {
      const { db, hubId } = setup("active", 3);
      for (let i = 0; i < seats; i++) user(db, hubId, "2026-10-15T00:00:00.000Z");
      const r = await closeCycle(db, hubId, NOV, { paymentProcessor: stub(), now: DEC_2 });
      expect(r.outcome === "not-billable" ? -1 : r.event.amountZAR, `${seats} seats`).toBe(rand);
    }
  });

  it("an active Hub with no users is closed at R0", async () => {
    const { db, hubId } = setup("active", 1);
    const r = await closeCycle(db, hubId, NOV, { paymentProcessor: stub(), now: DEC_2 });
    expect(r.outcome === "not-billable" ? null : r.event).toMatchObject({ activeSeatsAtEvent: 0, seatBlocksBilled: 0, amountZAR: 0 });
  });

  it("a user deactivated during the month is billed for that month, and their seat is free the next", async () => {
    const { db, hubId } = setup("active", 1);
    const keep = did();
    const leave = did();
    inviteUser(db, hubId, { did: keep, name: "Keep", role: "staff" }, new Date("2026-10-01T09:00:00.000Z"));
    inviteUser(db, hubId, { did: leave, name: "Leave", role: "staff" }, new Date("2026-10-01T09:00:00.000Z"));
    deactivateUser(db, hubId, leave, new Date("2026-11-20T09:00:00.000Z"));
    expect(getActiveCount(db, hubId, new Date("2026-11-25T00:00:00.000Z"))).toBe(2); // still held in November

    const r = await closeCycle(db, hubId, NOV, { paymentProcessor: stub(), now: DEC_2 });
    expect(r.outcome === "not-billable" ? null : r.event.activeSeatsAtEvent).toBe(2);
    expect(getActiveCount(db, hubId, DEC_2)).toBe(1); // released in December

    const dec = await closeCycle(db, hubId, "2026-12", { paymentProcessor: stub(), now: new Date("2027-01-01T00:00:00.000Z") });
    expect(dec.outcome === "not-billable" ? null : dec.event.activeSeatsAtEvent).toBe(1);
  });

  it("users added after the month ends are not billed for it, even when the close runs late", async () => {
    const { db, hubId } = setup("active", 2);
    user(db, hubId, "2026-11-10T00:00:00.000Z");
    user(db, hubId, "2026-12-01T10:00:00.000Z"); // joined before the late close
    const r = await closeCycle(db, hubId, NOV, { paymentProcessor: stub(), now: new Date("2026-12-05T00:00:00.000Z") });
    expect(r.outcome === "not-billable" ? null : r.event.activeSeatsAtEvent).toBe(1);
  });

  it("only that Hub's users count", async () => {
    const a = setup("active", 1);
    const otherHub = createHub(a.db, { name: "Other", vertical: "Farm" }, { issueDid: () => ({ did: did() }) });
    user(a.db, a.hubId, "2026-10-01T00:00:00.000Z");
    for (let i = 0; i < 4; i++) user(a.db, otherHub.hubId, "2026-10-01T00:00:00.000Z");
    const r = await closeCycle(a.db, a.hubId, NOV, { paymentProcessor: stub(), now: DEC_2 });
    expect(r.outcome === "not-billable" ? null : r.event.activeSeatsAtEvent).toBe(1);
  });
});

describe("when a month can be closed, and for which Hubs", () => {
  it("not before the month is over: the current month and a future month are refused", async () => {
    const { db, hubId } = setup();
    await expect(closeCycle(db, hubId, "2026-12", { paymentProcessor: stub(), now: DEC_2 })).rejects.toThrow(BillingCycleNotOver);
    await expect(closeCycle(db, hubId, "2027-03", { paymentProcessor: stub(), now: DEC_2 })).rejects.toThrow(BillingCycleNotOver);
    await expect(closeCycle(db, hubId, NOV, { paymentProcessor: stub(), now: new Date("2026-11-30T23:59:59.999Z") })).rejects.toThrow(BillingCycleNotOver);
    await expect(closeCycle(db, hubId, NOV, { paymentProcessor: stub(), now: DEC_1 })).resolves.toMatchObject({ outcome: "charged" });
  });

  it("draft, suspended and terminated Hubs are not billed, and nothing is written or charged", async () => {
    for (const status of ["draft", "suspended", "terminated"] as const) {
      const { db, hubId } = setup(status, 1);
      user(db, hubId, "2026-10-01T00:00:00.000Z");
      const processor = stub();
      expect(await closeCycle(db, hubId, NOV, { paymentProcessor: processor, now: DEC_2 }), status).toEqual({ outcome: "not-billable", hubStatus: status });
      expect(events(db, hubId)).toEqual([]);
      expect(processor.charges).toEqual([]);
    }
  });

  it("an unknown Hub or a bad month is an error", async () => {
    const { db } = setup();
    await expect(closeCycle(db, randomUUID(), NOV, { paymentProcessor: stub(), now: DEC_2 })).rejects.toThrow(/HubNotFound/);
    await expect(closeCycle(db, randomUUID(), "Nov", { paymentProcessor: stub(), now: DEC_2 })).rejects.toThrow(InvalidBillingMonth);
  });
});

describe("running it again", () => {
  it("a second close of the same month charges nothing more and writes nothing more", async () => {
    const { db, hubId } = setup("active", 1);
    user(db, hubId, "2026-10-01T00:00:00.000Z");
    const processor = stub();
    const first = await closeCycle(db, hubId, NOV, { paymentProcessor: processor, now: DEC_2 });
    user(db, hubId, "2026-11-30T00:00:00.000Z"); // a late correction to the roster does not reprice a closed month
    const second = await closeCycle(db, hubId, NOV, { paymentProcessor: processor, now: new Date("2026-12-03T00:00:00.000Z") });

    expect(second.outcome).toBe("already-charged");
    if (first.outcome === "not-billable" || second.outcome === "not-billable") throw new Error("unreachable");
    expect(second.event).toEqual(first.event);
    expect(processor.charges).toHaveLength(1);
    expect(events(db, hubId)).toHaveLength(2);
  });

  it("a failed charge is recorded and retried by the next run, with the same idempotency key", async () => {
    const { db, hubId } = setup("active", 1);
    user(db, hubId, "2026-10-01T00:00:00.000Z");
    const seen: ChargeRequest[] = [];
    let fail = true;
    const flaky: PaymentProcessor = {
      async charge(r) {
        seen.push(r);
        if (fail) throw new Error("processor unavailable");
      },
    };
    const first = await closeCycle(db, hubId, NOV, { paymentProcessor: flaky, now: DEC_2 });
    expect(first.outcome).toBe("charge-failed");
    expect(events(db, hubId).map((e) => e.eventType)).toEqual(["BillingCycleClose", "ChargeFailed"]);

    fail = false;
    const second = await closeCycle(db, hubId, NOV, { paymentProcessor: flaky, now: new Date("2026-12-03T00:00:00.000Z") });
    expect(second.outcome).toBe("charged");
    expect(seen).toHaveLength(2);
    expect(seen[0]!.idempotencyKey).toBe(seen[1]!.idempotencyKey); // the processor sees one charge, retried
    expect(events(db, hubId).map((e) => e.eventType)).toEqual(["BillingCycleClose", "ChargeFailed", "ChargeSubmitted"]);

    const third = await closeCycle(db, hubId, NOV, { paymentProcessor: flaky, now: new Date("2026-12-04T00:00:00.000Z") });
    expect(third.outcome).toBe("already-charged");
    expect(seen).toHaveLength(2);
  });

  it("two closes at the same time: one BillingCycleClose and one ChargeSubmitted, never two", async () => {
    const { db, hubId } = setup("active", 1);
    user(db, hubId, "2026-10-01T00:00:00.000Z");
    const processor = stub();
    const results = await Promise.all([1, 2, 3].map(() => closeCycle(db, hubId, NOV, { paymentProcessor: processor, now: DEC_2 })));
    const kinds = events(db, hubId).map((e) => e.eventType);
    expect(kinds.filter((k) => k === "BillingCycleClose")).toHaveLength(1);
    expect(kinds.filter((k) => k === "ChargeSubmitted")).toHaveLength(1);
    expect(results.map((r) => r.outcome).filter((o) => o === "charged")).toHaveLength(1);
    // Every caller got the same close event.
    expect(new Set(results.map((r) => (r.outcome === "not-billable" ? "" : r.event.eventId))).size).toBe(1);
    // Racing callers may each reach the processor, but always with the same idempotency key: one charge.
    expect(new Set(processor.charges.map((c) => c.idempotencyKey)).size).toBe(1);
  });

  it("the database itself refuses a second close or a second successful charge for a month", async () => {
    const { db, hubId } = setup("active", 1);
    await closeCycle(db, hubId, NOV, { paymentProcessor: stub(), now: DEC_2 });
    const row = { hubId, activeSeatCount: 0, seatBlocksBilled: 0, chargeZAR: 0, billingMonth: NOV, createdAt: DEC_2.toISOString() };
    expect(() => db.insert(billingEvents).values({ ...row, id: randomUUID(), eventType: "BillingCycleClose" }).run()).toThrow(/UNIQUE/);
    expect(() => db.insert(billingEvents).values({ ...row, id: randomUUID(), eventType: "ChargeSubmitted" }).run()).toThrow(/UNIQUE/);
    expect(() => db.insert(billingEvents).values({ ...row, id: randomUUID(), eventType: "ChargeFailed" }).run()).not.toThrow(); // failures may repeat
  });
});

describe("the billing record cannot be changed", () => {
  it("UPDATE and DELETE on a closed month are refused by the database", async () => {
    const { db, hubId } = setup("active", 1);
    user(db, hubId, "2026-10-01T00:00:00.000Z");
    await closeCycle(db, hubId, NOV, { paymentProcessor: stub(), now: DEC_2 });
    expect(() => db.update(billingEvents).set({ chargeZAR: 0 }).where(eq(billingEvents.hubId, hubId)).run()).toThrow(/append-only/);
    expect(() => db.delete(billingEvents).where(eq(billingEvents.hubId, hubId)).run()).toThrow(/append-only/);
    expect(events(db, hubId)[0]!.chargeZAR).toBe(100);
  });

  it("billing events carry no agent, model, token or latency fields, and neither does the charge request", async () => {
    const columns = Object.keys(billingEvents).concat(Object.keys(db0Columns()));
    const charge = createStubPaymentProcessor();
    const { db, hubId } = setup("active", 1);
    await closeCycle(db, hubId, NOV, { paymentProcessor: charge, now: DEC_2 });
    const names = [...columns, ...Object.keys(charge.charges[0]!), ...Object.keys(events(db, hubId)[0]!)];
    expect(names.filter((n) => /token|model|latency|agent|inference|prompt/i.test(n))).toEqual([]);
  });
});

/** The column names SQLite itself reports for billing_events. */
function db0Columns(): Record<string, true> {
  const { db } = setup();
  const rows = db.$client.prepare("PRAGMA table_info(billing_events)").all() as Array<{ name: string }>;
  return Object.fromEntries(rows.map((r) => [r.name, true as const]));
}
