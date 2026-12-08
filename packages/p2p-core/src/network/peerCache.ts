/**
 * Last-known peer cache: TASK-P2P-011.
 *
 * A Hub that cannot reach its bootstrap peers tries the peers it knew recently, then runs on
 * its own (island mode). Only records whose signature was verified go in; see discovery.ts.
 * Public data only: DID, endpoint addresses and times. Nothing private is stored here.
 */
import type Database from "better-sqlite3";
import type { HubPeerRecord } from "./discovery.js";
import { initHubDirectory, rememberHub } from "./hubDirectory.js";

const HOUR_MS = 3_600_000;
/** Most rows the cache keeps. The oldest (by lastSeen) go first. */
export const MAX_PEER_CACHE_ROWS = 1000;
/** Most endpoints kept per DID. */
export const MAX_ENDPOINTS_PER_DID = 16;

export type PeerCacheEntry = {
  hubId: string;
  did: string;
  multiaddr: string;
  /** Unix ms of the last time a verified record for this hub was seen. */
  lastSeen: number;
  /** Unix ms after which the entry is no longer used. */
  ttlExpiry: number;
};

export function initPeerCache(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS peer_cache (
      hubId     TEXT    NOT NULL,
      did       TEXT    NOT NULL,
      multiaddr TEXT    NOT NULL,
      lastSeen  INTEGER NOT NULL,
      ttlExpiry INTEGER NOT NULL,
      PRIMARY KEY (hubId, multiaddr),
      CHECK (ttlExpiry >= lastSeen)
    );
    CREATE INDEX IF NOT EXISTS idx_peer_cache_last_seen ON peer_cache (lastSeen DESC);
    CREATE INDEX IF NOT EXISTS idx_peer_cache_did ON peer_cache (did);
  `);
  initHubDirectory(db);
}

/**
 * Remember a verified record. The record's current endpoints replace whatever was cached for
 * that DID (never by hubId: a hub's own choice of hubId must not touch another DID's rows), so an address the hub stopped using does not linger.
 */
export function upsertPeer(
  db: Database.Database,
  record: Pick<HubPeerRecord, "hubId" | "did" | "publicEndpoints"> & Partial<Pick<HubPeerRecord, "name" | "vertical" | "publishedAt">>,
  opts: { ttlHours: number; now?: number }
): void {
  if (!(opts.ttlHours > 0)) throw new RangeError("ttlHours must be positive");
  const now = opts.now ?? Date.now();
  const expiry = now + opts.ttlHours * HOUR_MS;
  const { name, vertical, publishedAt } = record;
  db.transaction(() => {
    db.prepare("DELETE FROM peer_cache WHERE did = ?").run(record.did);
    const insert = db.prepare("INSERT OR IGNORE INTO peer_cache (hubId, did, multiaddr, lastSeen, ttlExpiry) VALUES (?, ?, ?, ?, ?)");
    // OR IGNORE: the primary key is still (hubId, multiaddr), so a row another DID holds is not taken over.
    for (const addr of [...new Set(record.publicEndpoints)].slice(0, MAX_ENDPOINTS_PER_DID)) insert.run(record.hubId, record.did, addr, now, expiry);
    // shortcut: eviction is by age only, a flood of fresh DIDs can push old rows out; add per-source limits later.
    db.prepare("DELETE FROM peer_cache WHERE rowid IN (SELECT rowid FROM peer_cache ORDER BY lastSeen DESC, rowid DESC LIMIT -1 OFFSET ?)").run(MAX_PEER_CACHE_ROWS);
    // A full verified record also names the Hub (hubDirectory.ts).
    if (name !== undefined && vertical !== undefined && publishedAt !== undefined) {
      rememberHub(db, { did: record.did, hubId: record.hubId, name, vertical, publishedAt }, now);
    }
  })();
}

/** Entries seen within `maxAgeHours` and not past their TTL, newest first. */
export function getRecent(db: Database.Database, maxAgeHours: number, now: number = Date.now()): PeerCacheEntry[] {
  return db.prepare(
    "SELECT hubId, did, multiaddr, lastSeen, ttlExpiry FROM peer_cache WHERE lastSeen >= ? AND ttlExpiry > ? ORDER BY lastSeen DESC, hubId, multiaddr"
  ).all(now - maxAgeHours * HOUR_MS, now) as PeerCacheEntry[];
}

/** Delete entries past their TTL. Returns how many rows went. */
export function pruneExpired(db: Database.Database, now: number = Date.now()): number {
  return db.prepare("DELETE FROM peer_cache WHERE ttlExpiry <= ?").run(now).changes;
}
