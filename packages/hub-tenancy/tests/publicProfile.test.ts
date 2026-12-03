// getHubPublicProfile: the part of a Hub record other Hubs may be told.
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { createHubDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { hubs } from "../src/db/schema.js";
import { createHub, activateHub } from "../src/lifecycle/provisioning.js";
import { getHubPublicProfile, transitionHubStatus, onHubStatusChange } from "../src/lifecycle/persistence.js";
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

describe("onHubStatusChange", () => {
  const seatsFor = (db: ReturnType<typeof setup>) => db.update(hubs).set({ seatBlocksPurchased: 1 }).run();

  it("reports each saved change once, with the old and the new status", () => {
    const db = setup();
    const hub = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid });
    const seen: Array<{ hubId: string; from: string; to: string }> = [];
    onHubStatusChange(db, (c) => seen.push(c));

    transitionHubStatus(db, hub.hubId, "active");
    transitionHubStatus(db, hub.hubId, "suspended");
    expect(seen).toEqual([
      { hubId: hub.hubId, from: "draft", to: "active" },
      { hubId: hub.hubId, from: "active", to: "suspended" },
    ]);
  });

  it("activateHub reports too", () => {
    const db = setup();
    const hub = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid });
    seatsFor(db);
    const seen: string[] = [];
    onHubStatusChange(db, (c) => seen.push(`${c.from}>${c.to}`));
    activateHub(db, hub.hubId);
    expect(seen).toEqual(["draft>active"]);
  });

  it("a change that fails reports nothing: invalid move, unknown Hub", () => {
    const db = setup();
    const hub = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid });
    const seen: unknown[] = [];
    onHubStatusChange(db, (c) => seen.push(c));
    expect(() => transitionHubStatus(db, hub.hubId, "terminated")).toThrow(); // draft cannot go straight to terminated
    expect(() => transitionHubStatus(db, randomUUID(), "active")).toThrow();
    expect(seen).toEqual([]);
    expect(getHubPublicProfile(db, hub.hubId)!.status).toBe("draft");
  });

  it("the listener sees the saved state", () => {
    const db = setup();
    const hub = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid });
    let statusSeen = "";
    onHubStatusChange(db, (c) => { statusSeen = getHubPublicProfile(db, c.hubId)!.status; });
    transitionHubStatus(db, hub.hubId, "active");
    expect(statusSeen).toBe("active");
  });

  it("a listener that throws cannot undo the change or stop the others", () => {
    const db = setup();
    const hub = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid });
    const after: string[] = [];
    onHubStatusChange(db, () => { throw new Error("listener bug"); });
    onHubStatusChange(db, (c) => after.push(c.to));
    expect(transitionHubStatus(db, hub.hubId, "active")).toBe("active");
    expect(after).toEqual(["active"]);
    expect(getHubPublicProfile(db, hub.hubId)!.status).toBe("active");
  });

  it("unsubscribing stops the calls, and another database object is not reported to", () => {
    const db = setup();
    const other = setup();
    const hub = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid });
    const seen: string[] = [];
    const stop = onHubStatusChange(other, (c) => seen.push(c.to));
    const stop2 = onHubStatusChange(db, (c) => seen.push(`db:${c.to}`));
    transitionHubStatus(db, hub.hubId, "active");
    expect(seen).toEqual(["db:active"]); // `other` heard nothing
    stop2();
    transitionHubStatus(db, hub.hubId, "suspended");
    expect(seen).toEqual(["db:active"]);
    stop();
  });
});
