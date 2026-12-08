// TASK-P2P-011: the last-known peer cache.
import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { initPeerCache, upsertPeer, getRecent, pruneExpired, MAX_PEER_CACHE_ROWS, MAX_ENDPOINTS_PER_DID } from "../src/network/peerCache.js";

const H = 3_600_000;
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const rec = (hubId: string, ...publicEndpoints: string[]) => ({ hubId, did: `did:key:z6Mk${hubId}`, publicEndpoints });

let db: Database.Database;
beforeEach(() => {
  db = new Database(":memory:");
  initPeerCache(db);
});

describe("peer cache", () => {
  it("stores one row per endpoint with last-seen and expiry times", () => {
    upsertPeer(db, rec("a", "/ip4/1.1.1.1/tcp/1", "/ip4/2.2.2.2/tcp/2"), { ttlHours: 72, now: T0 });
    expect(getRecent(db, 72, T0)).toEqual([
      { hubId: "a", did: "did:key:z6Mka", multiaddr: "/ip4/1.1.1.1/tcp/1", lastSeen: T0, ttlExpiry: T0 + 72 * H },
      { hubId: "a", did: "did:key:z6Mka", multiaddr: "/ip4/2.2.2.2/tcp/2", lastSeen: T0, ttlExpiry: T0 + 72 * H },
    ]);
  });

  it("initialising twice is harmless", () => {
    upsertPeer(db, rec("a", "/ip4/1.1.1.1/tcp/1"), { ttlHours: 1, now: T0 });
    initPeerCache(db);
    expect(getRecent(db, 1, T0)).toHaveLength(1);
  });

  it("a new record replaces the hub's old endpoints", () => {
    upsertPeer(db, rec("a", "/ip4/1.1.1.1/tcp/1", "/ip4/2.2.2.2/tcp/2"), { ttlHours: 72, now: T0 });
    upsertPeer(db, rec("a", "/ip4/3.3.3.3/tcp/3"), { ttlHours: 72, now: T0 + H });
    expect(getRecent(db, 72, T0 + H).map((e) => e.multiaddr)).toEqual(["/ip4/3.3.3.3/tcp/3"]);
  });

  it("repeated endpoints in one record are stored once", () => {
    upsertPeer(db, rec("a", "/ip4/1.1.1.1/tcp/1", "/ip4/1.1.1.1/tcp/1"), { ttlHours: 72, now: T0 });
    expect(getRecent(db, 72, T0)).toHaveLength(1);
  });

  it("getRecent returns newest first and leaves out entries older than the age asked for", () => {
    upsertPeer(db, rec("old", "/ip4/1.1.1.1/tcp/1"), { ttlHours: 72, now: T0 });
    upsertPeer(db, rec("new", "/ip4/2.2.2.2/tcp/2"), { ttlHours: 72, now: T0 + 10 * H });
    expect(getRecent(db, 72, T0 + 10 * H).map((e) => e.hubId)).toEqual(["new", "old"]);
    expect(getRecent(db, 5, T0 + 10 * H).map((e) => e.hubId)).toEqual(["new"]);
    expect(getRecent(db, 5, T0 + 20 * H)).toEqual([]);
  });

  it("getRecent never returns an entry past its TTL, even when it was seen recently", () => {
    upsertPeer(db, rec("a", "/ip4/1.1.1.1/tcp/1"), { ttlHours: 1, now: T0 });
    expect(getRecent(db, 72, T0 + H - 1)).toHaveLength(1);
    expect(getRecent(db, 72, T0 + H)).toEqual([]);
  });

  it("the 72 hour TTL: an entry is usable at 71h and gone at 72h", () => {
    upsertPeer(db, rec("a", "/ip4/1.1.1.1/tcp/1"), { ttlHours: 72, now: T0 });
    expect(getRecent(db, 72, T0 + 71 * H)).toHaveLength(1);
    expect(getRecent(db, 72, T0 + 72 * H)).toEqual([]);
  });

  it("pruneExpired deletes only expired rows and says how many", () => {
    upsertPeer(db, rec("short", "/ip4/1.1.1.1/tcp/1", "/ip4/1.1.1.1/tcp/2"), { ttlHours: 1, now: T0 });
    upsertPeer(db, rec("long", "/ip4/2.2.2.2/tcp/2"), { ttlHours: 72, now: T0 });
    expect(pruneExpired(db, T0 + 2 * H)).toBe(2);
    expect(getRecent(db, 100, T0 + 2 * H).map((e) => e.hubId)).toEqual(["long"]);
    expect(pruneExpired(db, T0 + 2 * H)).toBe(0);
  });

  it("refuses a TTL that is not positive", () => {
    for (const ttlHours of [0, -1, Number.NaN]) expect(() => upsertPeer(db, rec("a", "/x"), { ttlHours, now: T0 })).toThrow(RangeError);
  });

  it("a record with no endpoints clears the hub's entries", () => {
    upsertPeer(db, rec("a", "/ip4/1.1.1.1/tcp/1"), { ttlHours: 72, now: T0 });
    upsertPeer(db, rec("a"), { ttlHours: 72, now: T0 });
    expect(getRecent(db, 72, T0)).toEqual([]);
  });
});

describe("peer cache keyed by DID", () => {
  it("two DIDs that share a hubId do not overwrite each other", () => {
    const victim = { hubId: "shared", did: "did:key:z6Mvictim", publicEndpoints: ["/ip4/1.1.1.1/tcp/1"] };
    const attacker = { hubId: "shared", did: "did:key:z6Mattacker", publicEndpoints: ["/ip4/6.6.6.6/tcp/6"] };
    upsertPeer(db, victim, { ttlHours: 72, now: T0 });
    upsertPeer(db, attacker, { ttlHours: 72, now: T0 + 1 });
    const rows = getRecent(db, 72, T0 + 1);
    expect(rows.filter((r) => r.did === victim.did).map((r) => r.multiaddr)).toEqual(["/ip4/1.1.1.1/tcp/1"]);
    expect(rows.filter((r) => r.did === attacker.did)).toHaveLength(1);
  });

  it("an address another DID already holds under the same hubId is not taken over", () => {
    upsertPeer(db, { hubId: "shared", did: "did:key:z6Mv", publicEndpoints: ["/ip4/1.1.1.1/tcp/1"] }, { ttlHours: 72, now: T0 });
    upsertPeer(db, { hubId: "shared", did: "did:key:z6Ma", publicEndpoints: ["/ip4/1.1.1.1/tcp/1"] }, { ttlHours: 72, now: T0 + 1 });
    expect(getRecent(db, 72, T0 + 1).map((r) => r.did)).toEqual(["did:key:z6Mv"]);
  });

  it("keeps at most 16 endpoints per DID and 1000 rows in all", () => {
    const many = Array.from({ length: 40 }, (_, i) => `/ip4/9.9.9.9/tcp/${i + 1}`);
    upsertPeer(db, rec("big", ...many), { ttlHours: 72, now: T0 });
    expect(getRecent(db, 72, T0)).toHaveLength(MAX_ENDPOINTS_PER_DID);
    for (let i = 0; i < MAX_PEER_CACHE_ROWS + 50; i++) {
      upsertPeer(db, rec(`h${i}`, "/ip4/2.2.2.2/tcp/1"), { ttlHours: 72, now: T0 + 1 + i });
    }
    const rows = getRecent(db, 72, T0 + 5_000);
    expect(rows).toHaveLength(MAX_PEER_CACHE_ROWS);
    expect(rows.some((r) => r.hubId === "big")).toBe(false);
  });
});