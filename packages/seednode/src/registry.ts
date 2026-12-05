/**
 * The Seednode's seat list: which Hub holds how many seat blocks, one row per acknowledged purchase.
 *
 * Policy (A): any Hub whose request is validly signed gets its block; billing charges for it each
 * month. A purchase id is counted once: asking again for the same purchase gets the same answer and
 * adds nothing. A purchase id already used by another Hub is refused. Rows are never changed or
 * deleted (append-only; triggers abort UPDATE and DELETE).
 */
import type Database from "better-sqlite3";
import type { SeatAckDecision, SeatAckRequest } from "@sapps/p2p-core";

export function initSeatRegistry(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS seat_grants (
      purchase_id TEXT PRIMARY KEY,
      hub_did     TEXT NOT NULL,
      hub_id      TEXT NOT NULL,
      blocks      INTEGER NOT NULL CHECK (blocks = 1),
      granted_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS seat_grants_hub_idx ON seat_grants (hub_did);
    CREATE TRIGGER IF NOT EXISTS seat_grants_no_update BEFORE UPDATE ON seat_grants
      BEGIN SELECT RAISE(ABORT, 'seat_grants is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS seat_grants_no_delete BEFORE DELETE ON seat_grants
      BEGIN SELECT RAISE(ABORT, 'seat_grants is append-only'); END;
  `);
}

/** Seat blocks this Seednode holds for a Hub. */
export function seatBlocksFor(db: Database.Database, hubDid: string): number {
  const row = db.prepare("SELECT coalesce(sum(blocks), 0) AS n FROM seat_grants WHERE hub_did = ?").get(hubDid) as { n: number };
  return row.n;
}

/** Record one block for a checked request (signature, peer and clock already verified by the handler). */
export function recordSeatBlock(db: Database.Database, req: SeatAckRequest, now: Date = new Date()): ReturnType<SeatAckDecision> {
  return db.transaction(() => {
    const existing = db.prepare("SELECT hub_did AS hubDid FROM seat_grants WHERE purchase_id = ?").get(req.purchaseId) as { hubDid: string } | undefined;
    if (existing && existing.hubDid !== req.hubDid) return { status: "rejected" as const, reason: "purchase id already used by another Hub" };
    if (!existing) {
      db.prepare("INSERT INTO seat_grants (purchase_id, hub_did, hub_id, blocks, granted_at) VALUES (?, ?, ?, 1, ?)")
        .run(req.purchaseId, req.hubDid, req.hubId, now.toISOString());
    }
    return { status: "acked" as const, seatBlocksTotal: seatBlocksFor(db, req.hubDid) };
  })();
}
