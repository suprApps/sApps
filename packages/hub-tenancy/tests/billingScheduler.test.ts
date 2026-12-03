// The billing close runs on its own: catches up missed months, retries failed charges, never bills twice.
import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { createHubDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { billingEvents, hubs, hubUsers } from "../src/db/schema.js";
import { createHub } from "../src/lifecycle/provisioning.js";
import { transitionHubStatus } from "../src/lifecycle/persistence.js";
import { createStubPaymentProcessor, type PaymentProcessor } from "../src/billing/cycle.js";
import { monthsDue, startBillingScheduler, type BillingScheduler } from "../src/billing/scheduler.js";
import { generateKeyPair, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";

const did = () => publicKeyToDID(generateKeyPair().publicKey);
const schedulers: BillingScheduler[] = [];
afterEach(() => schedulers.splice(0).forEach((s) => s.stop()));

function setup(createdAt: string) {
  const db = createHubDb(":memory:");
  runMigrations(db);
  const hub = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid: () => ({ did: did() }), now: new Date(createdAt) });
  db.update(hubs).set({ seatBlocksPurchased: 1, createdAt }).run();
  transitionHubStatus(db, hub.hubId, "active", new Date(createdAt));
  db.insert(hubUsers).values({ did: did(), hubId: hub.hubId, name: "U", role: "owner", status: "active", addedAt: createdAt, deactivatedAt: null }).run();
  return { db, hubId: hub.hubId };
}
const types = (db: ReturnType<typeof setup>["db"], hubId: string) =>
  db.select().from(billingEvents).where(eq(billingEvents.hubId, hubId)).all().map((e) => `${e.billingMonth}:${e.eventType}`).sort();
const start = (db: ReturnType<typeof setup>["db"], o: Parameters<typeof startBillingScheduler>[1]) => {
  const s = startBillingScheduler(db, o);
  schedulers.push(s);
  return s;
};

describe("monthsDue (pure)", () => {
  const none = new Set<string>();
  it("every finished month since the Hub was created, oldest first, not the current one", () => {
    expect(monthsDue({ createdAt: "2026-08-20T00:00:00.000Z", closed: none, charged: none, now: new Date("2026-12-02T00:00:00.000Z"), maxCatchUpMonths: 24 }))
      .toEqual(["2026-08", "2026-09", "2026-10", "2026-11"]);
  });

  it("leaves out months that are closed and charged, keeps months closed but not charged", () => {
    expect(monthsDue({
      createdAt: "2026-08-20T00:00:00.000Z", closed: new Set(["2026-08", "2026-09", "2026-10"]), charged: new Set(["2026-08", "2026-10"]),
      now: new Date("2026-12-02T00:00:00.000Z"), maxCatchUpMonths: 24,
    })).toEqual(["2026-09", "2026-11"]);
  });

  it("a Hub created this month has nothing due; across a year end it works", () => {
    expect(monthsDue({ createdAt: "2026-12-01T00:00:00.000Z", closed: none, charged: none, now: new Date("2026-12-31T23:59:59.000Z"), maxCatchUpMonths: 24 })).toEqual([]);
    expect(monthsDue({ createdAt: "2026-11-05T00:00:00.000Z", closed: none, charged: none, now: new Date("2027-01-01T00:00:00.000Z"), maxCatchUpMonths: 24 }))
      .toEqual(["2026-11", "2026-12"]);
  });

  it("goes back no further than the catch-up limit", () => {
    expect(monthsDue({ createdAt: "2020-01-01T00:00:00.000Z", closed: none, charged: none, now: new Date("2026-12-02T00:00:00.000Z"), maxCatchUpMonths: 3 }))
      .toEqual(["2026-09", "2026-10", "2026-11"]);
  });
});

describe("the scheduler", () => {
  it("at start, closes and charges every missed month for that Hub", async () => {
    const { db, hubId } = setup("2026-09-10T00:00:00.000Z");
    const processor = createStubPaymentProcessor();
    const s = start(db, { hubId, paymentProcessor: processor, now: () => new Date("2026-12-02T00:00:00.000Z") });
    await s.runNow();
    expect(types(db, hubId)).toEqual([
      "2026-09:BillingCycleClose", "2026-09:ChargeSubmitted",
      "2026-10:BillingCycleClose", "2026-10:ChargeSubmitted",
      "2026-11:BillingCycleClose", "2026-11:ChargeSubmitted",
    ]);
    expect(processor.charges.map((c) => c.billingMonth)).toEqual(["2026-09", "2026-10", "2026-11"]);
  });

  it("running again does nothing more: no new events, no new charges", async () => {
    const { db, hubId } = setup("2026-10-10T00:00:00.000Z");
    const processor = createStubPaymentProcessor();
    const s = start(db, { hubId, paymentProcessor: processor, now: () => new Date("2026-12-02T00:00:00.000Z") });
    await s.runNow();
    const before = types(db, hubId);
    await s.runNow();
    await s.runNow();
    expect(types(db, hubId)).toEqual(before);
    expect(processor.charges).toHaveLength(2);
  });

  it("picks up a new month when the clock moves past it", async () => {
    const { db, hubId } = setup("2026-10-10T00:00:00.000Z");
    let clock = new Date("2026-11-15T00:00:00.000Z");
    const s = start(db, { hubId, paymentProcessor: createStubPaymentProcessor(), now: () => clock });
    await s.runNow();
    expect(types(db, hubId)).toEqual(["2026-10:BillingCycleClose", "2026-10:ChargeSubmitted"]);
    clock = new Date("2026-12-01T00:30:00.000Z");
    await s.runNow();
    expect(types(db, hubId)).toContain("2026-11:BillingCycleClose");
  });

  it("a failed charge is retried on the next run until it goes through", async () => {
    const { db, hubId } = setup("2026-11-10T00:00:00.000Z");
    let down = true;
    const errors: unknown[] = [];
    const flaky: PaymentProcessor = { async charge() { if (down) throw new Error("processor down"); } };
    const outcomes: string[] = [];
    const s = start(db, {
      hubId, paymentProcessor: flaky, now: () => new Date("2026-12-02T00:00:00.000Z"),
      onResult: (_m, r) => outcomes.push(r.outcome), onError: (e) => errors.push(e),
    });
    await s.runNow();
    await s.runNow();
    expect(outcomes.slice(-2)).toEqual(["charge-failed", "charge-failed"]);
    down = false;
    await s.runNow();
    expect(outcomes.at(-1)).toBe("charged");
    expect(types(db, hubId).filter((t) => t.endsWith("ChargeSubmitted"))).toEqual(["2026-11:ChargeSubmitted"]);
    expect(errors).toEqual([]); // a failed charge is a result, not an error
  });

  it("a suspended Hub is not billed; once active again, the missed month is billed on the next run", async () => {
    const { db, hubId } = setup("2026-11-01T00:00:00.000Z");
    transitionHubStatus(db, hubId, "suspended");
    const outcomes: string[] = [];
    const s = start(db, { hubId, paymentProcessor: createStubPaymentProcessor(), now: () => new Date("2026-12-02T00:00:00.000Z"), onResult: (_m, r) => outcomes.push(r.outcome) });
    await s.runNow();
    expect(types(db, hubId)).toEqual([]);
    expect(outcomes).toContain("not-billable");
    transitionHubStatus(db, hubId, "active");
    await s.runNow();
    expect(types(db, hubId)).toEqual(["2026-11:BillingCycleClose", "2026-11:ChargeSubmitted"]);
  });

  it("a Hub with no record yet: nothing happens and nothing breaks", async () => {
    const db = createHubDb(":memory:");
    runMigrations(db);
    const errors: unknown[] = [];
    const s = start(db, { hubId: randomUUID(), paymentProcessor: createStubPaymentProcessor(), onError: (e) => errors.push(e) });
    await s.runNow();
    expect(errors).toEqual([]);
  });

  it("only bills its own Hub", async () => {
    const a = setup("2026-11-01T00:00:00.000Z");
    const other = createHub(a.db, { name: "Other", vertical: "Farm" }, { issueDid: () => ({ did: did() }) });
    a.db.update(hubs).set({ seatBlocksPurchased: 1, createdAt: "2026-11-01T00:00:00.000Z" }).where(eq(hubs.hubId, other.hubId)).run();
    transitionHubStatus(a.db, other.hubId, "active");
    const s = start(a.db, { hubId: a.hubId, paymentProcessor: createStubPaymentProcessor(), now: () => new Date("2026-12-02T00:00:00.000Z") });
    await s.runNow();
    expect(types(a.db, other.hubId)).toEqual([]);
  });

  it("runs that are asked for at the same time do not overlap, and still bill once", async () => {
    const { db, hubId } = setup("2026-10-01T00:00:00.000Z");
    let inFlight = 0;
    let maxInFlight = 0;
    const slow: PaymentProcessor = {
      async charge() {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
      },
    };
    const s = start(db, { hubId, paymentProcessor: slow, now: () => new Date("2026-12-02T00:00:00.000Z") });
    await Promise.all([s.runNow(), s.runNow(), s.runNow()]);
    expect(maxInFlight).toBe(1);
    expect(types(db, hubId).filter((t) => t.endsWith("ChargeSubmitted"))).toHaveLength(2);
  });

  it("runs on its own timer, and stop() ends it", async () => {
    const { db, hubId } = setup("2026-11-01T00:00:00.000Z");
    let clock = new Date("2026-11-20T00:00:00.000Z");
    const s = start(db, { hubId, paymentProcessor: createStubPaymentProcessor(), intervalMs: 30, now: () => clock });
    await s.runNow();
    expect(types(db, hubId)).toEqual([]);
    clock = new Date("2026-12-01T00:10:00.000Z");
    const end = Date.now() + 3_000;
    while (!types(db, hubId).includes("2026-11:ChargeSubmitted") && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(types(db, hubId)).toContain("2026-11:ChargeSubmitted");

    s.stop();
    clock = new Date("2027-01-01T00:10:00.000Z");
    await new Promise((r) => setTimeout(r, 200));
    expect(types(db, hubId).some((t) => t.startsWith("2026-12"))).toBe(false);
    await s.runNow(); // a stopped scheduler does nothing
    expect(types(db, hubId).some((t) => t.startsWith("2026-12"))).toBe(false);
  });

  it("a handler that throws does not stop billing", async () => {
    const { db, hubId } = setup("2026-10-01T00:00:00.000Z");
    const s = start(db, {
      hubId, paymentProcessor: createStubPaymentProcessor(), now: () => new Date("2026-12-02T00:00:00.000Z"),
      onResult: () => { throw new Error("handler bug"); },
    });
    await s.runNow();
    expect(types(db, hubId).filter((t) => t.endsWith("ChargeSubmitted"))).toHaveLength(2);
  });
});
