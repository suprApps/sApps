/**
 * Outbound B2B message queue (P2P-032).
 *
 * SQLite-backed durable queue for messages that must be delivered to a remote Hub.
 * Provides at-least-once delivery with exponential backoff retry and a dead-letter
 * state for messages that exceed their attempt budget.
 *
 * Design decisions:
 *  - Uses better-sqlite3 directly (p2p-core owns its own queue table; no drizzle here).
 *  - `CREATE TABLE IF NOT EXISTS` is called by `initOutboundQueue` — the caller is
 *    responsible for calling this once at startup before any enqueue/drain.
 *  - The delivery function receives the parsed B2BTransaction and throws on failure.
 *    A throw increments the attempt counter and schedules the next retry.
 *  - Backoff: nextRetryAt = now + min(2^attempt seconds, MAX_BACKOFF_S) × 1000 ms.
 *    attempt=0 → 1 s, attempt=1 → 2 s, attempt=2 → 4 s … capped at 1 h (3600 s).
 *  - `drain` processes all items whose nextRetryAt ≤ now in a single pass.
 *    It is NOT concurrent — items are processed serially to avoid duplicate delivery
 *    races in a single-process Hub.
 *  - The table schema is intentionally minimal; the full B2BTransaction JSON blob is
 *    stored in the `message` column so the queue survives Hub restarts without needing
 *    the ERP domain schemas at the P2P layer.
 *
 * TASK-P2P-032
 */

import type Database from 'better-sqlite3';
import type { B2BTransaction } from '@sapps/shared-schemas';

// ── Constants ─────────────────────────────────────────────────────────────────

/** Maximum retry interval (seconds). 1 hour. */
const MAX_BACKOFF_S = 3_600;

/** Default maximum number of delivery attempts before marking a message dead. */
export const DEFAULT_MAX_ATTEMPTS = 5;

// ── Types ─────────────────────────────────────────────────────────────────────

export type QueueItemStatus = 'pending' | 'delivered' | 'dead';

/** A row as stored in SQLite (all timestamps are Unix epoch milliseconds). */
export type QueueRow = {
  id: number;
  targetHubDID: string;
  message: string;        // JSON-serialised B2BTransaction
  attempt: number;        // how many delivery attempts have been made so far
  maxAttempts: number;
  nextRetryAt: number;    // Unix ms — when this item becomes eligible for drain
  status: QueueItemStatus;
  createdAt: number;      // Unix ms
  lastAttemptAt: number | null;
};

export type EnqueueOptions = {
  /** Maximum delivery attempts. Defaults to DEFAULT_MAX_ATTEMPTS (5). */
  maxAttempts?: number;
  /**
   * Schedule the first attempt this many ms in the future.
   * Defaults to 0 (immediate).
   */
  delayMs?: number;
};

export type DrainOptions = {
  /**
   * Maximum number of items to process in a single drain call.
   * Defaults to 50.
   */
  batchSize?: number;
  /**
   * Try messages that are still waiting out a retry delay. Set after a peer reconnects: the delay was
   * for a peer that was down, and it is up now. Default false.
   */
  ignoreBackoff?: boolean;
  /** Retry delays. Default: 2^attempt seconds, capped at 1 hour. */
  retry?: RetryDelays;
};

/** Retry delay policy (from config.outboundRetry): delay = initialDelayMs * 2^(attempt-1), capped at maxDelayMs. */
export type RetryDelays = { initialDelayMs: number; maxDelayMs: number };

/**
 * Delay before the next try, after ttempt failed tries (attempt >= 1).
 * Without etry: the original 2^attempt seconds, capped at 1 hour.
 */
export function retryDelayMs(attempt: number, retry?: RetryDelays): number {
  if (!retry) return Math.min(Math.pow(2, attempt), MAX_BACKOFF_S) * 1_000;
  return Math.min(retry.initialDelayMs * Math.pow(2, attempt - 1), retry.maxDelayMs);
}

export type DrainResult = {
  delivered: number;
  retried: number;
  dead: number;
};

// ── Delivery function signature ────────────────────────────────────────────────

/**
 * Caller-supplied delivery function.
 * Receives the parsed B2BTransaction and must throw on delivery failure.
 * A thrown error triggers retry; a resolved promise marks the item delivered.
 */
export type DeliveryFn = (message: B2BTransaction) => Promise<void>;

// ── Schema ────────────────────────────────────────────────────────────────────

const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS outbound_b2b_queue (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    targetHubDID   TEXT    NOT NULL,
    message        TEXT    NOT NULL,
    attempt        INTEGER NOT NULL DEFAULT 0,
    maxAttempts    INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_ATTEMPTS},
    nextRetryAt    INTEGER NOT NULL,
    status         TEXT    NOT NULL DEFAULT 'pending'
                           CHECK(status IN ('pending','delivered','dead')),
    createdAt      INTEGER NOT NULL,
    lastAttemptAt  INTEGER
  )
`;

// ── Initialisation ────────────────────────────────────────────────────────────

/**
 * Create the outbound_b2b_queue table and index if they don't already exist.
 * Call once at Hub startup before any queue operations.
 */
export function initOutboundQueue(db: Database.Database): void {
  db.exec(CREATE_TABLE_SQL);
  // Partial indexes are not supported in all SQLite builds; use a plain index.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_obq_pending_retry
      ON outbound_b2b_queue (status, nextRetryAt)
  `);
}

// ── Core operations ────────────────────────────────────────────────────────────

/**
 * Enqueue a B2BTransaction for delivery to targetHubDID.
 * Returns the SQLite row id of the inserted queue item.
 */
export function enqueue(
  db: Database.Database,
  targetHubDID: string,
  message: B2BTransaction,
  options: EnqueueOptions = {}
): number {
  const { maxAttempts = DEFAULT_MAX_ATTEMPTS, delayMs = 0 } = options;
  const now = Date.now();
  const nextRetryAt = now + delayMs;

  const stmt = db.prepare(`
    INSERT INTO outbound_b2b_queue
      (targetHubDID, message, attempt, maxAttempts, nextRetryAt, status, createdAt, lastAttemptAt)
    VALUES
      (@targetHubDID, @message, 0, @maxAttempts, @nextRetryAt, 'pending', @createdAt, NULL)
  `);

  const result = stmt.run({
    targetHubDID,
    message: JSON.stringify(message),
    maxAttempts,
    nextRetryAt,
    createdAt: now,
  });

  return result.lastInsertRowid as number;
}

/**
 * Process all pending items whose nextRetryAt ≤ now.
 * Calls deliveryFn for each item serially.
 * On success → marks delivered.
 * On failure → increments attempt, schedules backoff retry, or marks dead if
 *              attempt >= maxAttempts.
 *
 * Returns counts of delivered / retried / dead items in this drain pass.
 */
export async function drain(
  db: Database.Database,
  deliveryFn: DeliveryFn,
  options: DrainOptions = {}
): Promise<DrainResult> {
  const { batchSize = 50, ignoreBackoff = false, retry } = options;
  const now = Date.now();

  // Oldest first (FIFO). Every pending row is read, not only the due ones, so that an older message
  // still waiting out its backoff holds back newer messages to the same Hub: they never overtake it.
  const rows = db.prepare<[number], QueueRow>(`
    SELECT * FROM outbound_b2b_queue
    WHERE  status = 'pending'
    ORDER BY createdAt ASC, id ASC
    LIMIT ?
  `).all(Math.max(batchSize, 1) * 20);

  let delivered = 0;
  let retried = 0;
  let dead = 0;
  let attempted = 0;
  // A Hub whose earlier message failed or is not due yet gets nothing newer in this pass.
  const blocked = new Set<string>();

  for (const row of rows) {
    if (attempted >= batchSize) break;
    if (blocked.has(row.targetHubDID)) continue;
    if (!ignoreBackoff && row.nextRetryAt > now) {
      blocked.add(row.targetHubDID);
      continue;
    }
    attempted++;

    let parsedMessage: B2BTransaction;
    try {
      parsedMessage = JSON.parse(row.message) as B2BTransaction;
    } catch {
      // Corrupt message — mark dead immediately.
      markDead(db, row.id);
      dead++;
      continue;
    }

    try {
      await deliveryFn(parsedMessage);
      markDelivered(db, row.id);
      delivered++;
    } catch {
      blocked.add(row.targetHubDID);
      const nextAttempt = row.attempt + 1;
      if (nextAttempt >= row.maxAttempts) {
        markDead(db, row.id);
        dead++;
      } else {
        const backoffMs = retryDelayMs(nextAttempt, retry);
        scheduleRetry(db, row.id, nextAttempt, Date.now() + backoffMs);
        retried++;
      }
    }
  }

  return { delivered, retried, dead };
}

/**
 * Mark a queue item as successfully delivered.
 */
export function markDelivered(db: Database.Database, id: number): void {
  db.prepare(`
    UPDATE outbound_b2b_queue
    SET    status = 'delivered', lastAttemptAt = ?
    WHERE  id = ?
  `).run(Date.now(), id);
}

/**
 * Mark a queue item as dead (no further retry attempts).
 */
export function markDead(db: Database.Database, id: number): void {
  db.prepare(`
    UPDATE outbound_b2b_queue
    SET    status = 'dead', lastAttemptAt = ?
    WHERE  id = ?
  `).run(Date.now(), id);
}

// ── Internal ───────────────────────────────────────────────────────────────────

function scheduleRetry(
  db: Database.Database,
  id: number,
  nextAttempt: number,
  nextRetryAt: number
): void {
  db.prepare(`
    UPDATE outbound_b2b_queue
    SET    attempt = ?, nextRetryAt = ?, lastAttemptAt = ?
    WHERE  id = ?
  `).run(nextAttempt, nextRetryAt, Date.now(), id);
}

// ── Utility queries ────────────────────────────────────────────────────────────

/**
 * Return a single queue row by id, or undefined if not found.
 * Useful in tests to assert state after operations.
 */
export function getQueueItem(
  db: Database.Database,
  id: number
): QueueRow | undefined {
  return db
    .prepare<[number], QueueRow>('SELECT * FROM outbound_b2b_queue WHERE id = ?')
    .get(id);
}

/**
 * Return all items in the queue with the given status.
 */
export function getQueueItemsByStatus(
  db: Database.Database,
  status: QueueItemStatus
): QueueRow[] {
  return db
    .prepare<[string], QueueRow>(
      'SELECT * FROM outbound_b2b_queue WHERE status = ? ORDER BY id'
    )
    .all(status);
}

/**
 * Count of pending items in the queue.
 */
export function pendingCount(db: Database.Database): number {
  const row = db
    .prepare<[], { count: number }>(
      "SELECT COUNT(*) as count FROM outbound_b2b_queue WHERE status = 'pending'"
    )
    .get();
  return row?.count ?? 0;
}
