/**
 * Test suite for P2P-032 — Outbound B2B Message Queue.
 *
 * Coverage:
 *  1. initOutboundQueue creates the table and indexes.
 *  2. enqueue inserts a message in pending status.
 *  3. drain processes pending items due for retry (nextRetryAt ≤ now).
 *  4. drain marks delivered on deliveryFn success.
 *  5. drain increments attempt and schedules backoff on deliveryFn failure.
 *  6. drain marks dead when attempt >= maxAttempts.
 *  7. Backoff is exponential: 2^attempt seconds, capped at 1 hour.
 *  8. drain respects batchSize.
 *  9. Corrupt message JSON → marked dead immediately.
 * 10. Multiple drain calls are idempotent (no duplicate delivery).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import {
  initOutboundQueue,
  enqueue,
  drain,
  markDelivered,
  markDead,
  getQueueItem,
  getQueueItemsByStatus,
  pendingCount,
  DEFAULT_MAX_ATTEMPTS,
  retryDelayMs,
  type DeliveryFn,
} from '../src/messaging/outboundQueue.js';
import type { B2BTransaction } from '@sapps/shared-schemas';

// ── Helpers ───────────────────────────────────────────────────────────────────

function createTestDB(): Database.Database {
  const db = new Database(':memory:');
  initOutboundQueue(db);
  return db;
}

function buildFakeTx(transactionId = 'tx-001'): B2BTransaction {
  return {
    '@context': 'https://sApps.io/vocab/v1',
    type: 'B2BTransaction',
    transactionId,
    fromHub: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
    toHub: 'did:key:z6MkqRYqQiSgvZQdnBytw86Qbs2ZWUkGv22od935YF4s8M7V',
    vertical: 'Farm',
    module: 'P2P',
    payload: { mock: 'data' },
    signedBy: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH#z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
    timestamp: new Date().toISOString(),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('P2P-032 — Outbound B2B Queue', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createTestDB();
  });

  afterEach(() => {
    db.close();
  });

  it('initOutboundQueue creates the table', () => {
    const result = db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='outbound_b2b_queue'"
      )
      .get();
    expect(result?.name).toBe('outbound_b2b_queue');
  });

  it('enqueue inserts a message in pending status', () => {
    const tx = buildFakeTx('tx-enq-001');
    const id = enqueue(db, tx.toHub, tx);

    expect(id).toBeGreaterThan(0);

    const row = getQueueItem(db, id);
    expect(row).toBeDefined();
    expect(row!.status).toBe('pending');
    expect(row!.targetHubDID).toBe(tx.toHub);
    expect(row!.attempt).toBe(0);
    expect(row!.maxAttempts).toBe(DEFAULT_MAX_ATTEMPTS);
    expect(JSON.parse(row!.message)).toEqual(tx);
  });

  it('enqueue respects custom maxAttempts and delayMs', () => {
    const tx = buildFakeTx('tx-custom');
    const now = Date.now();
    const id = enqueue(db, tx.toHub, tx, { maxAttempts: 3, delayMs: 5000 });

    const row = getQueueItem(db, id);
    expect(row!.maxAttempts).toBe(3);
    expect(row!.nextRetryAt).toBeGreaterThanOrEqual(now + 5000);
  });

  it('drain processes pending items and marks delivered on success', async () => {
    const tx = buildFakeTx('tx-drain-001');
    const id = enqueue(db, tx.toHub, tx);

    const deliveryFn: DeliveryFn = async (msg) => {
      expect(msg.transactionId).toBe('tx-drain-001');
      // Success — do nothing, just resolve.
    };

    const result = await drain(db, deliveryFn);
    expect(result.delivered).toBe(1);
    expect(result.retried).toBe(0);
    expect(result.dead).toBe(0);

    const row = getQueueItem(db, id);
    expect(row!.status).toBe('delivered');
    expect(row!.lastAttemptAt).toBeGreaterThan(0);
  });

  it('drain schedules retry on delivery failure', async () => {
    const tx = buildFakeTx('tx-drain-fail');
    const id = enqueue(db, tx.toHub, tx);

    const deliveryFn: DeliveryFn = async () => {
      throw new Error('Network unreachable');
    };

    const result = await drain(db, deliveryFn);
    expect(result.delivered).toBe(0);
    expect(result.retried).toBe(1);
    expect(result.dead).toBe(0);

    const row = getQueueItem(db, id);
    expect(row!.status).toBe('pending');
    expect(row!.attempt).toBe(1);
    expect(row!.nextRetryAt).toBeGreaterThan(Date.now());
  });

  it('drain marks dead after maxAttempts failures', async () => {
    const tx = buildFakeTx('tx-max-attempts');
    const id = enqueue(db, tx.toHub, tx, { maxAttempts: 2 });

    const deliveryFn: DeliveryFn = async () => {
      throw new Error('Always fail');
    };

    // First attempt → retried
    let result = await drain(db, deliveryFn);
    expect(result.retried).toBe(1);
    let row = getQueueItem(db, id);
    expect(row!.attempt).toBe(1);

    // Second attempt → dead (attempt 1 → 2, but maxAttempts=2)
    // Update nextRetryAt to now so it's eligible
    db.prepare('UPDATE outbound_b2b_queue SET nextRetryAt = ? WHERE id = ?').run(
      Date.now() - 1,
      id
    );
    result = await drain(db, deliveryFn);
    expect(result.dead).toBe(1);

    row = getQueueItem(db, id);
    expect(row!.status).toBe('dead');
    expect(row!.attempt).toBe(1); // attempt is NOT incremented on dead transition
  });

  it('exponential backoff capped at 1 hour', async () => {
    const tx = buildFakeTx('tx-backoff');
    const id = enqueue(db, tx.toHub, tx, { maxAttempts: 20 });

    const deliveryFn: DeliveryFn = async () => {
      throw new Error('Fail');
    };

    // Drain multiple times to test backoff progression
    // attempt=0 → 1: 2^1 = 2s = 2000ms
    await drain(db, deliveryFn);
    let row = getQueueItem(db, id);
    expect(row!.attempt).toBe(1);
    let expectedBackoff = 2 * 1000;
    expect(row!.nextRetryAt).toBeGreaterThanOrEqual(row!.lastAttemptAt! + expectedBackoff - 10);
    expect(row!.nextRetryAt).toBeLessThanOrEqual(row!.lastAttemptAt! + expectedBackoff + 10);

    // attempt=1 → 2: 2^2 = 4s
    db.prepare('UPDATE outbound_b2b_queue SET nextRetryAt = ? WHERE id = ?').run(
      Date.now() - 1,
      id
    );
    await drain(db, deliveryFn);
    row = getQueueItem(db, id);
    expect(row!.attempt).toBe(2);
    expectedBackoff = 4 * 1000;
    expect(row!.nextRetryAt).toBeGreaterThanOrEqual(row!.lastAttemptAt! + expectedBackoff - 10);

    // attempt=2 → 3: 2^3 = 8s
    db.prepare('UPDATE outbound_b2b_queue SET nextRetryAt = ? WHERE id = ?').run(
      Date.now() - 1,
      id
    );
    await drain(db, deliveryFn);
    row = getQueueItem(db, id);
    expect(row!.attempt).toBe(3);
    expectedBackoff = 8 * 1000;
    expect(row!.nextRetryAt).toBeGreaterThanOrEqual(row!.lastAttemptAt! + expectedBackoff - 10);

    // Skip ahead to attempt=15 (2^15 = 32768s > 3600s max) → capped at 3600s
    db.prepare('UPDATE outbound_b2b_queue SET attempt = ?, nextRetryAt = ? WHERE id = ?').run(
      15,
      Date.now() - 1,
      id
    );
    await drain(db, deliveryFn);
    row = getQueueItem(db, id);
    expect(row!.attempt).toBe(16);
    expectedBackoff = 3600 * 1000; // capped
    expect(row!.nextRetryAt).toBeGreaterThanOrEqual(row!.lastAttemptAt! + expectedBackoff - 10);
    expect(row!.nextRetryAt).toBeLessThanOrEqual(row!.lastAttemptAt! + expectedBackoff + 10);
  });

  it('drain respects batchSize', async () => {
    // Enqueue 10 items all eligible now
    for (let i = 0; i < 10; i++) {
      enqueue(db, 'did:key:target', buildFakeTx(`tx-batch-${i}`));
    }

    const deliveryFn: DeliveryFn = async () => {
      // Success
    };

    const result = await drain(db, deliveryFn, { batchSize: 3 });
    expect(result.delivered).toBe(3); // only 3 processed

    expect(pendingCount(db)).toBe(7);
  });

  it('drain marks corrupt message as dead immediately', async () => {
    const tx = buildFakeTx('tx-corrupt');
    const id = enqueue(db, tx.toHub, tx);

    // Corrupt the message JSON
    db.prepare('UPDATE outbound_b2b_queue SET message = ? WHERE id = ?').run(
      '{corrupt json',
      id
    );

    const deliveryFn: DeliveryFn = async () => {
      throw new Error('Should not be called');
    };

    const result = await drain(db, deliveryFn);
    expect(result.dead).toBe(1);

    const row = getQueueItem(db, id);
    expect(row!.status).toBe('dead');
  });

  it('drain only processes items where nextRetryAt ≤ now', async () => {
    const tx1 = buildFakeTx('tx-ready');
    const tx2 = buildFakeTx('tx-future');

    const id1 = enqueue(db, tx1.toHub, tx1); // eligible now
    const id2 = enqueue(db, tx2.toHub, tx2, { delayMs: 60_000 }); // 1 min future

    const deliveryFn: DeliveryFn = async () => {
      // Success
    };

    const result = await drain(db, deliveryFn);
    expect(result.delivered).toBe(1); // only tx1

    expect(getQueueItem(db, id1)!.status).toBe('delivered');
    expect(getQueueItem(db, id2)!.status).toBe('pending');
  });

  it('markDelivered and markDead update status correctly', () => {
    const tx = buildFakeTx('tx-mark');
    const id = enqueue(db, tx.toHub, tx);

    markDelivered(db, id);
    expect(getQueueItem(db, id)!.status).toBe('delivered');

    // Reset to pending for dead test
    db.prepare('UPDATE outbound_b2b_queue SET status = ? WHERE id = ?').run('pending', id);

    markDead(db, id);
    expect(getQueueItem(db, id)!.status).toBe('dead');
  });

  it('getQueueItemsByStatus returns correct items', () => {
    const tx1 = buildFakeTx('tx-pend-1');
    const tx2 = buildFakeTx('tx-pend-2');
    const tx3 = buildFakeTx('tx-deliv');

    const id1 = enqueue(db, tx1.toHub, tx1);
    const id2 = enqueue(db, tx2.toHub, tx2);
    const id3 = enqueue(db, tx3.toHub, tx3);
    markDelivered(db, id3);

    const pending = getQueueItemsByStatus(db, 'pending');
    expect(pending).toHaveLength(2);
    expect(pending.map((r) => r.id)).toContain(id1);
    expect(pending.map((r) => r.id)).toContain(id2);

    const delivered = getQueueItemsByStatus(db, 'delivered');
    expect(delivered).toHaveLength(1);
    expect(delivered[0].id).toBe(id3);
  });

  it('pendingCount returns correct count', () => {
    expect(pendingCount(db)).toBe(0);

    const tx1 = buildFakeTx('tx-count-1');
    const tx2 = buildFakeTx('tx-count-2');
    enqueue(db, tx1.toHub, tx1);
    enqueue(db, tx2.toHub, tx2);

    expect(pendingCount(db)).toBe(2);

    const id3 = enqueue(db, tx1.toHub, buildFakeTx('tx-count-3'));
    markDelivered(db, id3);

    expect(pendingCount(db)).toBe(2); // still 2 pending
  });

  it('multiple drain calls do not duplicate delivery', async () => {
    const tx = buildFakeTx('tx-idempotent');
    const id = enqueue(db, tx.toHub, tx);

    const calls: string[] = [];
    const deliveryFn: DeliveryFn = async (msg) => {
      calls.push(msg.transactionId);
    };

    await drain(db, deliveryFn);
    expect(calls).toEqual(['tx-idempotent']);

    // Drain again — no pending items now
    await drain(db, deliveryFn);
    expect(calls).toEqual(['tx-idempotent']); // not called again

    expect(getQueueItem(db, id)!.status).toBe('delivered');
  });
});

describe('outboundRetry policy (fake clock)', () => {
  const retry = { initialDelayMs: 5_000, maxDelayMs: 3_600_000 };
  const fail: DeliveryFn = async () => { throw new Error('peer down'); };
  let db: Database.Database;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    db = createTestDB();
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  it('maxAttempts 48 is still pending after attempt 5 and dead only after attempt 48', async () => {
    const id = enqueue(db, buildFakeTx().toHub, buildFakeTx(), { maxAttempts: 48 });
    for (let n = 1; n <= 47; n++) {
      await drain(db, fail, { retry, ignoreBackoff: true });
      const row = getQueueItem(db, id)!;
      expect(row.status).toBe('pending');
      expect(row.attempt).toBe(n);
    }
    const last = await drain(db, fail, { retry, ignoreBackoff: true });
    expect(last.dead).toBe(1);
    expect(getQueueItem(db, id)!.status).toBe('dead');
  });

  it('delays double from initialDelayMs and stop at maxDelayMs', async () => {
    const id = enqueue(db, buildFakeTx().toHub, buildFakeTx(), { maxAttempts: 48 });
    const delays: number[] = [];
    for (let n = 1; n <= 20; n++) {
      await drain(db, fail, { retry });
      delays.push(getQueueItem(db, id)!.nextRetryAt - Date.now());
      vi.advanceTimersByTime(delays[n - 1]!);
    }
    expect(delays.slice(0, 4)).toEqual([5_000, 10_000, 20_000, 40_000]);
    expect(Math.max(...delays)).toBe(3_600_000);
    expect(delays[19]).toBe(3_600_000);
    expect(retryDelayMs(48, retry)).toBe(3_600_000);
  });

  it('without a policy the default 5 attempts and 2^n second delays still apply', async () => {
    const id = enqueue(db, buildFakeTx().toHub, buildFakeTx());
    expect(getQueueItem(db, id)!.maxAttempts).toBe(DEFAULT_MAX_ATTEMPTS);
    await drain(db, fail);
    expect(getQueueItem(db, id)!.nextRetryAt - Date.now()).toBe(2_000);
    for (let n = 2; n <= 5; n++) await drain(db, fail, { ignoreBackoff: true });
    expect(getQueueItem(db, id)!.status).toBe('dead');
  });
});