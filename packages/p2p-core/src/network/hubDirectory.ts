/**
 * Hub name directory: which name another Hub gave itself in its signed public record.
 *
 * Only verified HubPeerRecords go in (the same records the peer cache takes; see discovery.ts), so a
 * name is always the one that Hub's own key signed. It is still SELF-DECLARED: any Hub may call
 * itself anything, so the UI shows the DID beside it. Public data only: DID, hub id, name, vertical,
 * when the record was published and when it was seen. Names do not expire with the peer cache TTL;
 * a newer record replaces an older one, an older one never replaces a newer one.
 */
import type Database from "better-sqlite3";
import type { HubPeerRecord } from "./discovery.js";

export type HubDirectoryEntry = { did: string; hubId: string; name: string; vertical: string; publishedAt: string; lastSeen: number };

export function initHubDirectory(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hub_directory (
      did         TEXT    PRIMARY KEY,
      hubId       TEXT    NOT NULL,
      name        TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
      vertical    TEXT    NOT NULL,
      publishedAt TEXT    NOT NULL,
      lastSeen    INTEGER NOT NULL
    );
  `);
}

/** Remember the name in a VERIFIED record. Returns true when the entry was added or changed. */
export function rememberHub(
  db: Database.Database,
  record: Pick<HubPeerRecord, "did" | "hubId" | "name" | "vertical" | "publishedAt">,
  now: number = Date.now()
): boolean {
  const changes = db.prepare(
    `INSERT INTO hub_directory (did, hubId, name, vertical, publishedAt, lastSeen) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(did) DO UPDATE SET hubId = excluded.hubId, name = excluded.name, vertical = excluded.vertical,
       publishedAt = excluded.publishedAt, lastSeen = excluded.lastSeen
     WHERE excluded.publishedAt >= hub_directory.publishedAt`,
  ).run(record.did, record.hubId, record.name, record.vertical, record.publishedAt, now).changes;
  return changes === 1;
}

/** The name a Hub signed for itself, or null when this Hub has never seen its record. */
export function hubNameFor(db: Database.Database, did: string): string | null {
  const row = db.prepare("SELECT name FROM hub_directory WHERE did = ?").get(did) as { name: string } | undefined;
  return row?.name ?? null;
}
