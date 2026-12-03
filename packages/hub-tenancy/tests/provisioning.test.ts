// TASK-TEN-011 — Hub provisioning flow
import { describe, it, expect, vi } from "vitest";
import { eq } from "drizzle-orm";
import { generateKeyPair, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";
import { createHubDb } from "../src/db/client.js";
import { hubs } from "../src/db/schema.js";
import {
  createHub,
  activateHub,
  SeatBlockRequired,
  type HubEventEmitter,
} from "../src/lifecycle/provisioning.js";
import { HubNotFound, getHubStatus } from "../src/lifecycle/persistence.js";
import { InvalidLifecycleTransition } from "../src/lifecycle/stateMachine.js";

function makeDb() {
  const db = createHubDb(":memory:");
  (db as any).session.client.exec(`
    CREATE TABLE hubs (
      hub_id TEXT PRIMARY KEY, did TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      vertical TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft',
      seat_blocks_purchased INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );`);
  return db;
}

const issueDid = () => ({ did: publicKeyToDID(generateKeyPair().publicKey) });

function makeBus() {
  const emit = vi.fn();
  const bus: HubEventEmitter = { emit };
  return { bus, emit };
}

/** Stand-in for TEN-013: the Seednode ACK has arrived and one block is unlocked. */
function unlockOneSeatBlock(db: ReturnType<typeof makeDb>, hubId: string) {
  db.update(hubs).set({ seatBlocksPurchased: 1 }).where(eq(hubs.hubId, hubId)).run();
}

describe("TEN-011 createHub", () => {
  it("inserts a draft hub with a real did:key and zero seat blocks", () => {
    const db = makeDb();
    const hub = createHub(db, { name: "Green Acres", vertical: "Farm" }, { issueDid });
    expect(hub.status).toBe("draft");
    expect(hub.did.startsWith("did:key:z6Mk")).toBe(true);
    expect(hub.seatBlocksPurchased).toBe(0);
    expect(getHubStatus(db, hub.hubId)).toBe("draft");
  });

  it("gives each hub a distinct DID and id", () => {
    const db = makeDb();
    const a = createHub(db, { name: "A", vertical: "Farm" }, { issueDid });
    const b = createHub(db, { name: "B", vertical: "Eatery" }, { issueDid });
    expect(a.did).not.toBe(b.did);
    expect(a.hubId).not.toBe(b.hubId);
  });

  it("rejects an unknown vertical and a blank name; inserts nothing", () => {
    const db = makeDb();
    expect(() => createHub(db, { name: "X", vertical: "Bank" as never }, { issueDid })).toThrow();
    expect(() => createHub(db, { name: "  ", vertical: "Farm" }, { issueDid })).toThrow();
    expect(db.select().from(hubs).all()).toHaveLength(0);
  });

  it("rejects a malformed issued DID", () => {
    const db = makeDb();
    expect(() =>
      createHub(db, { name: "X", vertical: "Farm" }, { issueDid: () => ({ did: "nope" }) })
    ).toThrow(/invalid/);
  });
});

describe("TEN-011 activateHub", () => {
  it("create -> unlock seat block -> activate sets active and emits HubActivated", () => {
    const db = makeDb();
    const { bus, emit } = makeBus();
    const hub = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid });
    unlockOneSeatBlock(db, hub.hubId);

    const active = activateHub(db, hub.hubId, { bus });

    expect(active.status).toBe("active");
    expect(getHubStatus(db, hub.hubId)).toBe("active");
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("HubActivated", { hubId: hub.hubId, did: hub.did });
  });

  it("fails without a seat block: stays draft, no event", () => {
    const db = makeDb();
    const { bus, emit } = makeBus();
    const hub = createHub(db, { name: "Shop", vertical: "Reseller" }, { issueDid });

    expect(() => activateHub(db, hub.hubId, { bus })).toThrow(SeatBlockRequired);
    expect(getHubStatus(db, hub.hubId)).toBe("draft");
    expect(emit).not.toHaveBeenCalled();
  });

  it("throws HubNotFound for an unknown hub", () => {
    expect(() => activateHub(makeDb(), "missing")).toThrow(HubNotFound);
  });

  it("rejects activating a hub that is already active, with no second event", () => {
    const db = makeDb();
    const { bus, emit } = makeBus();
    const hub = createHub(db, { name: "Cafe", vertical: "Eatery" }, { issueDid });
    unlockOneSeatBlock(db, hub.hubId);
    activateHub(db, hub.hubId, { bus });

    expect(() => activateHub(db, hub.hubId, { bus })).toThrow(InvalidLifecycleTransition);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it("works without a bus", () => {
    const db = makeDb();
    const hub = createHub(db, { name: "W", vertical: "Workshop" }, { issueDid });
    unlockOneSeatBlock(db, hub.hubId);
    expect(activateHub(db, hub.hubId).status).toBe("active");
  });
});
