import { describe, expect, it } from "vitest";
import { createHubDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { hubUsers } from "../src/db/schema.js";
import { createHub } from "../src/lifecycle/provisioning.js";
import { getActiveHubUser, getHubUserName } from "../src/seats/service.js";

const A = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const B = "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";

describe("getActiveHubUser", () => {
  it("finds an active member of this Hub only", () => {
    const db = createHubDb(":memory:");
    runMigrations(db);
    const mk = (name: string, did: string) => createHub(db, { name, vertical: "Farm" }, { issueDid: () => ({ did }) }).hubId;
    const h1 = mk("One", "did:key:z6MkHubOne");
    const h2 = mk("Two", "did:key:z6MkHubTwo");
    const at = "2026-11-01T00:00:00.000Z";
    db.insert(hubUsers).values({ did: A, hubId: h1, name: "A", role: "admin", status: "active", addedAt: at, deactivatedAt: null }).run();
    db.insert(hubUsers).values({ did: B, hubId: h1, name: "B", role: "staff", status: "deactivated", addedAt: at, deactivatedAt: at }).run();

    expect(getActiveHubUser(db, h1, A)).toEqual({ did: A, role: "admin" });
    expect(getActiveHubUser(db, h1, B)).toBeNull(); // deactivated
    expect(getActiveHubUser(db, h2, A)).toBeNull(); // another Hub's user
    expect(getActiveHubUser(db, h1, "did:key:z6MkNobody")).toBeNull();

    // A name for an audit record: deactivated users too, but only this Hub's.
    expect(getHubUserName(db, h1, A)).toBe("A");
    expect(getHubUserName(db, h1, B)).toBe("B");
    expect(getHubUserName(db, h2, A)).toBeNull();
    expect(getHubUserName(db, h1, "did:key:z6MkNobody")).toBeNull();
  });
});
