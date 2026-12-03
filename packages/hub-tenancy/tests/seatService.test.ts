// TASK-TEN-012 — seat roster + enforcement
import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { createHubDb } from "../src/db/client.js";
import { hubs, hubUsers } from "../src/db/schema.js";
import { checkSeatCap, SeatLimitExceeded } from "../src/seats/enforcement.js";
import {
  inviteUser,
  deactivateUser,
  getActiveCount,
  HubNotWritable,
  UserAlreadyOnRoster,
  UserNotFound,
} from "../src/seats/service.js";
import { HubNotFound } from "../src/lifecycle/persistence.js";
import { monthlyChargeZAR } from "../src/billing/seats.js";

const DEC = new Date("2026-12-10T10:00:00.000Z");
const JAN = new Date("2027-01-02T10:00:00.000Z");

function makeDb(blocks = 1, status = "active") {
  const db = createHubDb(":memory:");
  (db as any).session.client.exec(`
    CREATE TABLE hubs (
      hub_id TEXT PRIMARY KEY, did TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      vertical TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft',
      seat_blocks_purchased INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE hub_users (
      did TEXT PRIMARY KEY, hub_id TEXT NOT NULL REFERENCES hubs(hub_id),
      name TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      bootstrap INTEGER NOT NULL DEFAULT 0, added_at TEXT NOT NULL, deactivated_at TEXT
    );`);
  db.insert(hubs).values({
    hubId: "h1", did: "did:key:z6MkHub", name: "Hub", vertical: "Farm", status,
    seatBlocksPurchased: blocks, createdAt: "x", updatedAt: "x",
  }).run();
  return db;
}

const user = (n: number) => ({ did: `did:key:z6MkUser${n}`, name: `User ${n}`, role: "staff" as const });

describe("checkSeatCap (pure)", () => {
  it("allows below the cap", () => {
    expect(() => checkSeatCap(4, 1)).not.toThrow();
    expect(() => checkSeatCap(9, 2)).not.toThrow();
  });
  it("throws at the cap", () => {
    expect(() => checkSeatCap(5, 1)).toThrow(SeatLimitExceeded);
    expect(() => checkSeatCap(10, 2)).toThrow(SeatLimitExceeded);
  });
  it("throws with zero blocks purchased", () => {
    expect(() => checkSeatCap(0, 0)).toThrow(SeatLimitExceeded);
  });
});

describe("inviteUser", () => {
  it("1-5 users cost R100 and fit one block", () => {
    const db = makeDb(1);
    for (let i = 1; i <= 5; i++) {
      inviteUser(db, "h1", user(i), DEC);
      expect(monthlyChargeZAR(getActiveCount(db, "h1", DEC))).toBe(100);
    }
    expect(getActiveCount(db, "h1", DEC)).toBe(5);
  });

  it("the 6th invite throws SeatLimitExceeded and creates no user", () => {
    const db = makeDb(1);
    for (let i = 1; i <= 5; i++) inviteUser(db, "h1", user(i), DEC);
    expect(() => inviteUser(db, "h1", user(6), DEC)).toThrow(SeatLimitExceeded);
    expect(getActiveCount(db, "h1", DEC)).toBe(5);
    expect(db.select().from(hubUsers).all()).toHaveLength(5);
  });

  it("a second block opens five more seats", () => {
    const db = makeDb(2);
    for (let i = 1; i <= 10; i++) inviteUser(db, "h1", user(i), DEC);
    expect(() => inviteUser(db, "h1", user(11), DEC)).toThrow(SeatLimitExceeded);
  });

  it("rejects every invite when no block is purchased", () => {
    const db = makeDb(0);
    expect(() => inviteUser(db, "h1", user(1), DEC)).toThrow(SeatLimitExceeded);
  });

  it("rejects a consumer role: consumers are not roster members", () => {
    const db = makeDb(1);
    expect(() => inviteUser(db, "h1", { ...user(1), role: "consumer" as never }, DEC)).toThrow();
    expect(getActiveCount(db, "h1", DEC)).toBe(0);
  });

  it("rejects bad input and duplicates", () => {
    const db = makeDb(1);
    expect(() => inviteUser(db, "h1", { ...user(1), did: "nope" }, DEC)).toThrow();
    inviteUser(db, "h1", user(1), DEC);
    expect(() => inviteUser(db, "h1", user(1), DEC)).toThrow(UserAlreadyOnRoster);
  });

  it("rejects unknown, suspended and terminated hubs", () => {
    expect(() => inviteUser(makeDb(1), "nope", user(1), DEC)).toThrow(HubNotFound);
    expect(() => inviteUser(makeDb(1, "suspended"), "h1", user(1), DEC)).toThrow(HubNotWritable);
    expect(() => inviteUser(makeDb(1, "terminated"), "h1", user(1), DEC)).toThrow(HubNotWritable);
  });
});

describe("deactivateUser", () => {
  it("keeps the seat occupied until the billing month changes", () => {
    const db = makeDb(1);
    for (let i = 1; i <= 5; i++) inviteUser(db, "h1", user(i), DEC);

    deactivateUser(db, "h1", user(1).did, DEC);

    expect(getActiveCount(db, "h1", DEC)).toBe(5);
    expect(() => inviteUser(db, "h1", user(6), DEC)).toThrow(SeatLimitExceeded);

    expect(getActiveCount(db, "h1", JAN)).toBe(4);
    inviteUser(db, "h1", user(6), JAN);
    expect(getActiveCount(db, "h1", JAN)).toBe(5);
  });

  it("records status and deactivatedAt", () => {
    const db = makeDb(1);
    inviteUser(db, "h1", user(1), DEC);
    deactivateUser(db, "h1", user(1).did, DEC);
    const row = db.select().from(hubUsers).where(eq(hubUsers.did, user(1).did)).get()!;
    expect(row.status).toBe("deactivated");
    expect(row.deactivatedAt).toBe(DEC.toISOString());
  });

  it("is idempotent and keeps the first deactivation time", () => {
    const db = makeDb(1);
    inviteUser(db, "h1", user(1), DEC);
    deactivateUser(db, "h1", user(1).did, DEC);
    deactivateUser(db, "h1", user(1).did, JAN);
    const row = db.select().from(hubUsers).where(eq(hubUsers.did, user(1).did)).get()!;
    expect(row.deactivatedAt).toBe(DEC.toISOString());
  });

  it("throws UserNotFound for an unknown user", () => {
    expect(() => deactivateUser(makeDb(1), "h1", "did:key:nobody", DEC)).toThrow(UserNotFound);
  });
});
