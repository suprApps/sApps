// Hub Tenancy migrations: they build the schema, are safe to repeat, and enforce its rules.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createHubDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { billingEvents, hubUsers, hubs, outboundQueue, seatPurchaseEvents } from "../src/db/schema.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

const T = "2026-12-01T00:00:00.000Z";
const fresh = () => { const db = createHubDb(":memory:"); runMigrations(db); return db; };
const hub = (over: Record<string, unknown> = {}) => ({
  hubId: "h1", did: "did:key:z6MkHub", name: "Hub", vertical: "Farm", status: "draft", seatBlocksPurchased: 0,
  createdAt: T, updatedAt: T, ...over,
});
const withHub = () => { const db = fresh(); db.insert(hubs).values(hub()).run(); return db; };

describe("runMigrations", () => {
  it("creates every table", () => {
    const db = fresh();
    const names = (db as any).$client.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_\\_%' ESCAPE '\\'").all()
      .map((r: { name: string }) => r.name);
    expect(names).toEqual(expect.arrayContaining(["hubs", "hub_users", "billing_events", "seat_purchase_events", "outbound_queue"]));
  });

  it("can run on every start: a second run changes nothing and keeps the data", () => {
    const db = fresh();
    db.insert(hubs).values(hub()).run();
    runMigrations(db);
    runMigrations(db);
    expect(db.select().from(hubs).all()).toHaveLength(1);
  });

  it("upgrades a database file that already exists, keeping its rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "sapps-tenancy-"));
    dirs.push(dir);
    const file = join(dir, "hub.db");

    const first = createHubDb(file);
    runMigrations(first);
    first.insert(hubs).values(hub()).run();
    (first as any).$client.close();

    const again = createHubDb(file);
    runMigrations(again);
    expect(again.select().from(hubs).get()).toMatchObject({ hubId: "h1", status: "draft" });
    (again as any).$client.close();
  });
});

describe("constraints", () => {
  it("rejects impossible hub states", () => {
    const db = fresh();
    expect(() => db.insert(hubs).values(hub({ status: "zombie" })).run()).toThrow();
    expect(() => db.insert(hubs).values(hub({ seatBlocksPurchased: -1 })).run()).toThrow();
    db.insert(hubs).values(hub()).run();
    expect(() => db.insert(hubs).values(hub({ hubId: "h2" })).run()).toThrow(); // duplicate DID
  });

  it("rejects bad roster rows and keeps status and deactivation time consistent", () => {
    const db = withHub();
    const user = { did: "did:key:u1", hubId: "h1", name: "U", role: "staff", status: "active", bootstrap: false, addedAt: T };
    expect(() => db.insert(hubUsers).values({ ...user, role: "consumer" }).run()).toThrow();
    expect(() => db.insert(hubUsers).values({ ...user, status: "gone" }).run()).toThrow();
    expect(() => db.insert(hubUsers).values({ ...user, status: "deactivated" }).run()).toThrow(); // no time
    expect(() => db.insert(hubUsers).values({ ...user, deactivatedAt: T }).run()).toThrow(); // time but still active
    expect(() => db.insert(hubUsers).values({ ...user, hubId: "nope" }).run()).toThrow(); // unknown hub
    db.insert(hubUsers).values({ ...user, status: "deactivated", deactivatedAt: T }).run();
  });

  it("rejects bad seat purchases and keeps acked and ackedAt consistent", () => {
    const db = withHub();
    const p = { id: "p1", hubId: "h1", blocksAdded: 1, status: "pending", emittedAt: T };
    expect(() => db.insert(seatPurchaseEvents).values({ ...p, blocksAdded: 0 }).run()).toThrow();
    expect(() => db.insert(seatPurchaseEvents).values({ ...p, status: "done" }).run()).toThrow();
    expect(() => db.insert(seatPurchaseEvents).values({ ...p, status: "acked" }).run()).toThrow(); // no ack time
    expect(() => db.insert(seatPurchaseEvents).values({ ...p, ackedAt: T }).run()).toThrow(); // ack time, not acked
    db.insert(seatPurchaseEvents).values({ ...p, status: "acked", ackedAt: T }).run();
  });

  it("rejects a bad outbound-queue status", () => {
    const db = withHub();
    const q = { id: "q1", hubId: "h1", eventType: "X", payload: "{}", idempotencyKey: "k1", createdAt: T };
    expect(() => db.insert(outboundQueue).values({ ...q, status: "lost" }).run()).toThrow();
    db.insert(outboundQueue).values(q).run();
    expect(() => db.insert(outboundQueue).values({ ...q, id: "q2" }).run()).toThrow(); // duplicate idempotency key
  });
});

describe("billing_events", () => {
  const event = { id: "b1", hubId: "h1", eventType: "BillingCycleClose", activeSeatCount: 6, seatBlocksBilled: 2, chargeZAR: 200, billingMonth: "2026-11", createdAt: T };

  it("rejects negative amounts and a malformed month", () => {
    const db = withHub();
    expect(() => db.insert(billingEvents).values({ ...event, chargeZAR: -1 }).run()).toThrow();
    expect(() => db.insert(billingEvents).values({ ...event, activeSeatCount: -1 }).run()).toThrow();
    expect(() => db.insert(billingEvents).values({ ...event, billingMonth: "November" }).run()).toThrow();
    expect(() => db.insert(billingEvents).values({ ...event, billingMonth: "2026-1" }).run()).toThrow();
    db.insert(billingEvents).values(event).run();
  });

  it("is append-only: UPDATE and DELETE are aborted, so a past charge cannot be rewritten", () => {
    const db = withHub();
    db.insert(billingEvents).values(event).run();
    expect(() => db.update(billingEvents).set({ chargeZAR: 1 }).where(eq(billingEvents.id, "b1")).run()).toThrow(/append-only/);
    expect(() => db.update(billingEvents).set({ billingMonth: "2026-12" }).run()).toThrow(/append-only/);
    expect(() => db.delete(billingEvents).where(eq(billingEvents.id, "b1")).run()).toThrow(/append-only/);
    expect(() => db.delete(billingEvents).run()).toThrow(/append-only/);
    expect(db.select().from(billingEvents).get()).toMatchObject({ chargeZAR: 200, billingMonth: "2026-11" });
  });

  it("a correction is a new row, and both are kept", () => {
    const db = withHub();
    db.insert(billingEvents).values(event).run();
    db.insert(billingEvents).values({ ...event, id: "b2", eventType: "BillingCorrection", chargeZAR: 100 }).run();
    expect(db.select().from(billingEvents).all()).toHaveLength(2);
  });
});
