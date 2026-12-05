// Hub name directory: names from verified peer records, newest record wins.
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { hubNameFor, initHubDirectory, rememberHub } from "../src/network/hubDirectory.js";
import { initPeerCache, upsertPeer } from "../src/network/peerCache.js";

const DID = "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";
const HUB = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const rec = (name: string, publishedAt: string) => ({ did: DID, hubId: HUB, name, vertical: "Farm" as const, publishedAt });

describe("hub directory", () => {
  it("remembers a name; a newer record replaces it, an older one does not", () => {
    const db = new Database(":memory:");
    initHubDirectory(db);
    initHubDirectory(db); // twice is fine
    expect(hubNameFor(db, DID)).toBeNull();
    expect(rememberHub(db, rec("Seed Co", "2026-11-02T00:00:00.000Z"))).toBe(true);
    expect(hubNameFor(db, DID)).toBe("Seed Co");
    expect(rememberHub(db, rec("Old Name", "2026-11-01T00:00:00.000Z"))).toBe(false);
    expect(hubNameFor(db, DID)).toBe("Seed Co");
    expect(rememberHub(db, rec("Seed Co (Pty) Ltd", "2026-11-03T00:00:00.000Z"))).toBe(true);
    expect(hubNameFor(db, DID)).toBe("Seed Co (Pty) Ltd");
    expect(hubNameFor(db, "did:key:z6MkOther")).toBeNull();
  });

  it("refuses an empty or too long name at the database", () => {
    const db = new Database(":memory:");
    initHubDirectory(db);
    expect(() => rememberHub(db, rec("", "2026-11-02T00:00:00.000Z"))).toThrow();
    expect(() => rememberHub(db, rec("x".repeat(101), "2026-11-02T00:00:00.000Z"))).toThrow();
  });

  it("upsertPeer fills it from a full record and leaves it alone for an address-only one", () => {
    const db = new Database(":memory:");
    initPeerCache(db);
    upsertPeer(db, { hubId: HUB, did: DID, publicEndpoints: ["/ip4/127.0.0.1/tcp/1"] }, { ttlHours: 1 });
    expect(hubNameFor(db, DID)).toBeNull();
    upsertPeer(db, { ...rec("Seed Co", "2026-11-02T00:00:00.000Z"), publicEndpoints: ["/ip4/127.0.0.1/tcp/1"] }, { ttlHours: 1 });
    expect(hubNameFor(db, DID)).toBe("Seed Co");
  });
});
