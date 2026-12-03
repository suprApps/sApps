// getHubPublicProfile: the part of a Hub record other Hubs may be told.
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { createHubDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { hubs } from "../src/db/schema.js";
import { createHub } from "../src/lifecycle/provisioning.js";
import { getHubPublicProfile, transitionHubStatus } from "../src/lifecycle/persistence.js";
import { generateKeyPair, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";

const issueDid = () => ({ did: publicKeyToDID(generateKeyPair().publicKey) });
function setup() {
  const db = createHubDb(":memory:");
  runMigrations(db);
  return db;
}

describe("getHubPublicProfile", () => {
  it("returns id, DID, name, vertical and status, and nothing else", () => {
    const db = setup();
    const hub = createHub(db, { name: "Green Acres", vertical: "Farm" }, { issueDid });
    const profile = getHubPublicProfile(db, hub.hubId);
    expect(profile).toEqual({ hubId: hub.hubId, did: hub.did, name: "Green Acres", vertical: "Farm", status: "draft" });
    expect(Object.keys(profile!).sort()).toEqual(["did", "hubId", "name", "status", "vertical"]);
  });

  it("follows the lifecycle: the status it returns is the stored one", () => {
    const db = setup();
    const hub = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid });
    db.update(hubs).set({ seatBlocksPurchased: 1 }).run();
    transitionHubStatus(db, hub.hubId, "active");
    expect(getHubPublicProfile(db, hub.hubId)!.status).toBe("active");
    transitionHubStatus(db, hub.hubId, "suspended");
    expect(getHubPublicProfile(db, hub.hubId)!.status).toBe("suspended");
    transitionHubStatus(db, hub.hubId, "terminated");
    expect(getHubPublicProfile(db, hub.hubId)!.status).toBe("terminated");
  });

  it("an unknown id gives null", () => {
    expect(getHubPublicProfile(setup(), randomUUID())).toBeNull();
  });

  it("a row with a vertical that is not valid is an error, not a guess", () => {
    const db = setup();
    const hub = createHub(db, { name: "X", vertical: "Farm" }, { issueDid });
    db.$client.prepare("UPDATE hubs SET vertical = 'Bank' WHERE hub_id = ?").run(hub.hubId);
    expect(() => getHubPublicProfile(db, hub.hubId)).toThrow();
  });
});
