// Owner bootstrap: the first owner of a Hub, set once.
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createHubDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { hubs, hubUsers } from "../src/db/schema.js";
import { createHub } from "../src/lifecycle/provisioning.js";
import { transitionHubStatus } from "../src/lifecycle/persistence.js";
import { bootstrapOwner, getActiveCount, getActiveHubUser, inviteUser, OwnerAlreadySet, UserAlreadyOnRoster, HubNotWritable } from "../src/seats/service.js";
import { HubNotFound } from "../src/lifecycle/persistence.js";

const A = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const B = "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";
const AT = new Date("2026-12-01T10:00:00.000Z");

function setup() {
  const db = createHubDb(":memory:");
  runMigrations(db);
  let n = 0;
  const mk = () => createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid: () => ({ did: `did:key:z6MkHub${++n}` }) }).hubId;
  return { db, mk };
}

describe("bootstrapOwner", () => {
  it("makes the first owner of a draft Hub, active and marked as the bootstrap user", () => {
    const { db, mk } = setup();
    const hubId = mk();
    bootstrapOwner(db, hubId, { did: A, name: "Thandi" }, AT);
    expect(getActiveHubUser(db, hubId, A)).toEqual({ did: A, role: "owner" });
    expect(db.select().from(hubUsers).get()).toMatchObject({ did: A, name: "Thandi", role: "owner", status: "active", bootstrap: true, addedAt: AT.toISOString() });
    expect(getActiveCount(db, hubId, AT)).toBe(1); // the owner holds a seat like anyone else
  });

  it("is write-once: a second call, or one after any user exists, is refused", () => {
    const { db, mk } = setup();
    const hubId = mk();
    bootstrapOwner(db, hubId, { did: A, name: "Owner" });
    expect(() => bootstrapOwner(db, hubId, { did: B, name: "Second" })).toThrow(OwnerAlreadySet);
    expect(db.select().from(hubUsers).all()).toHaveLength(1);
  });

  it("refused after the owner is deactivated too: it never re-opens", () => {
    const { db, mk } = setup();
    const hubId = mk();
    bootstrapOwner(db, hubId, { did: A, name: "Owner" });
    db.update(hubUsers).set({ status: "deactivated", deactivatedAt: AT.toISOString() }).where(eq(hubUsers.did, A)).run();
    expect(() => bootstrapOwner(db, hubId, { did: B, name: "Taker" })).toThrow(OwnerAlreadySet);
  });

  it("the database also allows one bootstrap user per Hub, and only as owner", () => {
    const { db, mk } = setup();
    const hubId = mk();
    bootstrapOwner(db, hubId, { did: A, name: "Owner" });
    const insert = (did: string, role: string) => db.$client.prepare(
      "INSERT INTO hub_users (did, hub_id, name, role, status, bootstrap, added_at) VALUES (?, ?, 'X', ?, 'active', 1, ?)"
    ).run(did, hubId, role, AT.toISOString());
    expect(() => insert(B, "owner")).toThrow(/UNIQUE/);
    const other = mk();
    expect(() => db.$client.prepare("INSERT INTO hub_users (did, hub_id, name, role, status, bootstrap, added_at) VALUES (?, ?, 'X', 'staff', 'active', 1, ?)").run(B, other, AT.toISOString())).toThrow(/CHECK/);
  });

  it("refuses a DID that is already a user of another Hub", () => {
    const { db, mk } = setup();
    bootstrapOwner(db, mk(), { did: A, name: "Owner" });
    expect(() => bootstrapOwner(db, mk(), { did: A, name: "Owner" })).toThrow(UserAlreadyOnRoster);
  });

  it("refuses a missing, suspended or terminated Hub, and bad input", () => {
    const { db, mk } = setup();
    expect(() => bootstrapOwner(db, "nope", { did: A, name: "O" })).toThrow(HubNotFound);
    const hubId = mk();
    db.update(hubs).set({ seatBlocksPurchased: 1 }).where(eq(hubs.hubId, hubId)).run();
    transitionHubStatus(db, hubId, "active");
    transitionHubStatus(db, hubId, "suspended");
    expect(() => bootstrapOwner(db, hubId, { did: A, name: "O" })).toThrow(HubNotWritable);
    expect(() => bootstrapOwner(db, mk(), { did: "not-a-did", name: "O" })).toThrow();
    expect(() => bootstrapOwner(db, mk(), { did: A, name: "" })).toThrow();
  });

  it("an active Hub with no users can still get its first owner; invites then follow the seat cap", () => {
    const { db, mk } = setup();
    const hubId = mk();
    db.update(hubs).set({ seatBlocksPurchased: 1 }).where(eq(hubs.hubId, hubId)).run();
    transitionHubStatus(db, hubId, "active");
    bootstrapOwner(db, hubId, { did: A, name: "Owner" });
    for (let i = 0; i < 4; i++) inviteUser(db, hubId, { did: `did:key:z6MkStaff${i}`, name: "S", role: "staff" });
    expect(() => inviteUser(db, hubId, { did: "did:key:z6MkOneTooMany", name: "S", role: "staff" })).toThrow(/SeatLimitExceeded/);
  });
});
