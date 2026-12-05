// Async seat block unlock — TASK-TEN-013
//
// Flow: record a `pending` purchase -> ask the Seednode to ACK -> only on ACK
// add the block. No optimistic unlock: while the ACK is outstanding, and after
// a timeout or rejection, seatBlocksPurchased is unchanged.
//
// The Seednode call is injected (`requestAck`); this module has no transport code.
// Purchase rows are never deleted; their status moves pending -> acked | failed.

import { randomUUID } from "node:crypto";
import { eq, and, sql } from "drizzle-orm";
import type { HubDb } from "../db/client.js";
import { hubs, seatPurchaseEvents } from "../db/schema.js";
import { HubNotFound } from "../lifecycle/persistence.js";
import { HubNotWritable } from "../seats/service.js";

export const DEFAULT_ACK_TIMEOUT_MS = 10_000;

export type SeatPurchaseRequest = {
  purchaseId: string; // idempotency key for the Seednode
  hubId: string;
  blocks: 1;
};

/** Resolves when the Seednode has acknowledged. Rejects (or aborts) otherwise. */
export type SeednodeAckFn = (
  request: SeatPurchaseRequest,
  signal: AbortSignal
) => Promise<void>;

export type SeatBlockUnlockedEvent = {
  hubId: string;
  purchaseId: string;
  seatBlocksPurchased: number;
};

export interface SeatEventEmitter {
  emit(event: "SeatBlockUnlocked", payload: SeatBlockUnlockedEvent): void;
}

export class SeatUnlockFailed extends Error {
  constructor(
    public readonly purchaseId: string,
    public readonly reason: "timeout" | "rejected",
    public readonly cause?: unknown
  ) {
    super(`SeatUnlockFailed: purchase ${purchaseId} was not acknowledged (${reason})`);
    this.name = "SeatUnlockFailed";
  }
}

export type PurchaseDeps = {
  requestAck: SeednodeAckFn;
  timeoutMs?: number;
  bus?: SeatEventEmitter;
  now?: () => Date;
  newId?: () => string;
};

export async function purchaseSeatBlock(
  db: HubDb,
  hubId: string,
  deps: PurchaseDeps
): Promise<SeatBlockUnlockedEvent> {
  const now = deps.now ?? (() => new Date());
  const purchaseId = (deps.newId ?? randomUUID)();

  const hub = db.select().from(hubs).where(eq(hubs.hubId, hubId)).get();
  if (!hub) throw new HubNotFound(hubId);
  if (hub.status === "suspended" || hub.status === "terminated") {
    throw new HubNotWritable(hubId, hub.status);
  }

  db.insert(seatPurchaseEvents)
    .values({
      id: purchaseId,
      hubId,
      blocksAdded: 1,
      status: "pending",
      emittedAt: now().toISOString(),
    })
    .run();

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;

  try {
    await Promise.race([
      deps.requestAck({ purchaseId, hubId, blocks: 1 }, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Settle the race as a timeout first: an ACK call that honours the signal rejects as soon
          // as it is aborted, and must not turn a timeout into a "rejected".
          reject(new SeatUnlockFailed(purchaseId, "timeout"));
          controller.abort();
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    markFailed(db, purchaseId);
    if (err instanceof SeatUnlockFailed) throw err;
    throw new SeatUnlockFailed(purchaseId, "rejected", err);
  } finally {
    clearTimeout(timer);
  }

  // ACK received. Acknowledge the row and add the block in one transaction;
  // the status guard means a row already marked failed can never unlock seats.
  const unlocked = db.transaction((tx) => {
    const acked = tx
      .update(seatPurchaseEvents)
      .set({ status: "acked", ackedAt: now().toISOString() })
      .where(and(eq(seatPurchaseEvents.id, purchaseId), eq(seatPurchaseEvents.status, "pending")))
      .run();
    if (acked.changes !== 1) return null;

    tx.update(hubs)
      .set({
        seatBlocksPurchased: sql`${hubs.seatBlocksPurchased} + 1`,
        updatedAt: now().toISOString(),
      })
      .where(eq(hubs.hubId, hubId))
      .run();
    return tx.select().from(hubs).where(eq(hubs.hubId, hubId)).get()!;
  });

  if (!unlocked) throw new SeatUnlockFailed(purchaseId, "rejected");

  const event: SeatBlockUnlockedEvent = {
    hubId,
    purchaseId,
    seatBlocksPurchased: unlocked.seatBlocksPurchased,
  };
  deps.bus?.emit("SeatBlockUnlocked", event);
  return event;
}

/**
 * Startup job: mark orphaned `pending` purchases as `failed`.
 *
 * Call once at Hub startup, before accepting purchases. A pending row that
 * survives a restart has no live request behind it, so it can never be
 * acknowledged by this process. Seats are never added here.
 *
 * `olderThanMs` (default 0) leaves rows newer than the cutoff untouched, for
 * callers that run this while purchases may be in flight.
 * Returns the number of rows failed.
 */
export function failStalePendingPurchases(
  db: HubDb,
  options: { olderThanMs?: number; now?: Date } = {}
): number {
  const cutoff = new Date((options.now ?? new Date()).getTime() - (options.olderThanMs ?? 0));
  const result = db
    .update(seatPurchaseEvents)
    .set({ status: "failed" })
    .where(
      and(
        eq(seatPurchaseEvents.status, "pending"),
        sql`${seatPurchaseEvents.emittedAt} <= ${cutoff.toISOString()}`
      )
    )
    .run();
  return result.changes;
}

function markFailed(db: HubDb, purchaseId: string): void {
  db.update(seatPurchaseEvents)
    .set({ status: "failed" })
    .where(and(eq(seatPurchaseEvents.id, purchaseId), eq(seatPurchaseEvents.status, "pending")))
    .run();
}
