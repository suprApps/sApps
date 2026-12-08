/**
 * Replay protection for received B2B messages.
 *
 * A message is "claimed" once, after it has been fully verified (schema, signature, signer
 * binding). A second claim for the same (sender, transactionId) fails. Two rules make the
 * protection complete rather than best-effort:
 *
 *   1. Messages older than `maxAgeMs` are refused outright. So when a record is pruned for
 *      age, the message it covered can no longer be replayed: it is too old to be accepted.
 *   2. Records are kept for `maxAgeMs + marginMs`. The margin covers the sender's clock being
 *      ahead of ours, so a record never expires before its message becomes too old.
 *
 * Records are keyed by sender AND transaction id, so one Hub cannot use up another Hub's ids.
 * `maxAgeMs` must exceed the longest time a message can sit in a sender's outbound queue
 * (a Hub that is offline for days still delivers when it reconnects).
 */

import type Database from 'better-sqlite3';

/** 7 days: comfortably longer than the offline outbound-queue window. */
export const DEFAULT_REPLAY_WINDOW_MS = 7 * 24 * 3_600_000;
/** Covers sender clock skew (the validator allows 30 s). */
export const DEFAULT_REPLAY_MARGIN_MS = 60_000;

export interface ReplayGuard {
  /** Messages with a timestamp older than this are refused before claiming. */
  readonly maxAgeMs: number;
  /** Record (fromHub, transactionId) as seen. Returns false if it was already recorded. Atomic. */
  claim(fromHub: string, transactionId: string): boolean;
  /** Forget a claim, so the sender's retry is accepted. Used when the message was not applied. */
  release(fromHub: string, transactionId: string): void;
}

export type ReplayGuardOptions = {
  maxAgeMs?: number;
  marginMs?: number;
  /** Clock, in epoch milliseconds. For tests. */
  now?: () => number;
};

function resolve(options: ReplayGuardOptions) {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_REPLAY_WINDOW_MS;
  const marginMs = options.marginMs ?? DEFAULT_REPLAY_MARGIN_MS;
  if (!(Number.isFinite(maxAgeMs) && maxAgeMs > 0)) throw new RangeError('maxAgeMs must be a positive number');
  if (!(Number.isFinite(marginMs) && marginMs >= 0)) throw new RangeError('marginMs must be 0 or more');
  return { maxAgeMs, retainMs: maxAgeMs + marginMs, now: options.now ?? Date.now };
}

/** In memory only: forgets everything on restart. For tests and tools. */
export class MemoryReplayGuard implements ReplayGuard {
  readonly maxAgeMs: number;
  private readonly retainMs: number;
  private readonly now: () => number;
  private readonly seen = new Map<string, number>();

  constructor(options: ReplayGuardOptions = {}) {
    const r = resolve(options);
    this.maxAgeMs = r.maxAgeMs;
    this.retainMs = r.retainMs;
    this.now = r.now;
  }

  claim(fromHub: string, transactionId: string): boolean {
    const now = this.now();
    for (const [key, at] of this.seen) if (at < now - this.retainMs) this.seen.delete(key);
    const key = `${fromHub}\n${transactionId}`;
    if (this.seen.has(key)) return false;
    this.seen.set(key, now);
    return true;
  }

  release(fromHub: string, transactionId: string): void {
    this.seen.delete(`${fromHub}\n${transactionId}`);
  }

  size(): number {
    return this.seen.size;
  }
}

/** Persistent: survives restarts. Stores one small row per accepted message. */
export class SqliteReplayGuard implements ReplayGuard {
  readonly maxAgeMs: number;
  private readonly retainMs: number;
  private readonly now: () => number;
  private lastPrune = 0;
  private readonly insert: Database.Statement;
  private readonly prune: Database.Statement;
  private readonly count: Database.Statement;
  private readonly remove: Database.Statement;

  constructor(db: Database.Database, options: ReplayGuardOptions = {}) {
    const r = resolve(options);
    this.maxAgeMs = r.maxAgeMs;
    this.retainMs = r.retainMs;
    this.now = r.now;

    db.exec(`
      CREATE TABLE IF NOT EXISTS seen_messages (
        from_hub       TEXT    NOT NULL,
        transaction_id TEXT    NOT NULL,
        seen_at        INTEGER NOT NULL,
        PRIMARY KEY (from_hub, transaction_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS seen_messages_seen_at_idx ON seen_messages (seen_at);
    `);
    this.insert = db.prepare('INSERT OR IGNORE INTO seen_messages (from_hub, transaction_id, seen_at) VALUES (?, ?, ?)');
    this.prune = db.prepare('DELETE FROM seen_messages WHERE seen_at < ?');
    this.remove = db.prepare('DELETE FROM seen_messages WHERE from_hub = ? AND transaction_id = ?');
    this.count = db.prepare('SELECT COUNT(*) AS n FROM seen_messages');
  }

  claim(fromHub: string, transactionId: string): boolean {
    const now = this.now();
    // Pruning is cheap but not free; once a minute is enough to keep the table bounded.
    if (now - this.lastPrune >= 60_000) {
      this.prune.run(now - this.retainMs);
      this.lastPrune = now;
    }
    return this.insert.run(fromHub, transactionId, now).changes === 1;
  }

  release(fromHub: string, transactionId: string): void {
    this.remove.run(fromHub, transactionId);
  }

  size(): number {
    return (this.count.get() as { n: number }).n;
  }
}
