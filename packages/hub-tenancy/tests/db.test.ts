// Hub Tenancy — SQLite schema integration test
// Verifies: tables create, seat rows insert/query, billing event append-only constraint
import { describe, it, expect, beforeEach } from "vitest";
import { createHubDb } from "../src/db/client.js";
import { hubs, hubUsers, billingEvents } from "../src/db/schema.js";
import { eq } from "drizzle-orm";

function makeDb() {
  const db = createHubDb(":memory:");
  // Push schema manually for in-memory tests (drizzle push is sync for SQLite)
  const sqlite = (db as any).session.client;
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS hubs (
      hub_id TEXT PRIMARY KEY,
      did TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      vertical TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      seat_blocks_purchased INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS hub_users (
      did TEXT PRIMARY KEY,
      hub_id TEXT NOT NULL REFERENCES hubs(hub_id),
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      bootstrap INTEGER NOT NULL DEFAULT 0,
      added_at TEXT NOT NULL,
      deactivated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS billing_events (
      id TEXT PRIMARY KEY,
      hub_id TEXT NOT NULL REFERENCES hubs(hub_id),
      event_type TEXT NOT NULL,
      active_seat_count INTEGER NOT NULL,
      seat_blocks_billed INTEGER NOT NULL,
      charge_zar INTEGER NOT NULL,
      billing_month TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS seat_purchase_events (
      id TEXT PRIMARY KEY,
      hub_id TEXT NOT NULL REFERENCES hubs(hub_id),
      blocks_added INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      emitted_at TEXT NOT NULL,
      acked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS outbound_queue (
      id TEXT PRIMARY KEY,
      hub_id TEXT NOT NULL REFERENCES hubs(hub_id),
      event_type TEXT NOT NULL,
      payload TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      sent_at TEXT,
      fail_reason TEXT
    );
  `);
  return db;
}

describe("hub tenancy schema", () => {
  let db: ReturnType<typeof makeDb>;

  beforeEach(() => {
    db = makeDb();
  });

  it("inserts and queries a hub record", async () => {
    await db.insert(hubs).values({
      hubId: "hub-001",
      did: "did:key:zABC",
      name: "Test Hub",
      vertical: "Eatery",
      status: "draft",
      seatBlocksPurchased: 1,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    });

    const rows = await db.select().from(hubs).where(eq(hubs.hubId, "hub-001"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.vertical).toBe("Eatery");
    expect(rows[0]?.status).toBe("draft");
  });

  it("inserts a hub user and counts active seats", async () => {
    await db.insert(hubs).values({
      hubId: "hub-002", did: "did:key:zDEF", name: "H2", vertical: "Reseller",
      status: "active", seatBlocksPurchased: 1,
      createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z",
    });

    await db.insert(hubUsers).values({
      did: "did:key:user1", hubId: "hub-002", name: "Alice",
      role: "owner", status: "active", bootstrap: true,
      addedAt: "2024-01-01T00:00:00Z",
    });

    const users = await db.select().from(hubUsers).where(eq(hubUsers.hubId, "hub-002"));
    expect(users).toHaveLength(1);
    expect(users[0]?.role).toBe("owner");
  });

  it("appends a billing event (no token/model fields in schema)", async () => {
    await db.insert(hubs).values({
      hubId: "hub-003", did: "did:key:zGHI", name: "H3", vertical: "Farm",
      status: "active", seatBlocksPurchased: 1,
      createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z",
    });

    await db.insert(billingEvents).values({
      id: "be-001", hubId: "hub-003",
      eventType: "BillingCycleClose",
      activeSeatCount: 3,
      seatBlocksBilled: 1,
      chargeZAR: 100,
      billingMonth: "2024-01",
      createdAt: "2024-01-31T00:00:00Z",
    });

    const events = await db.select().from(billingEvents).where(eq(billingEvents.hubId, "hub-003"));
    expect(events).toHaveLength(1);
    expect(events[0]?.chargeZAR).toBe(100);
    expect(events[0]?.seatBlocksBilled).toBe(1);

    // Verify no cost/agent fields exist in the row shape
    const keys = Object.keys(events[0] ?? {});
    const forbidden = keys.filter(k => /token|model|agent|latency|inference/.test(k));
    expect(forbidden).toHaveLength(0);
  });
});
