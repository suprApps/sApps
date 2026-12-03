/**
 * P2I persistence and event emission — TASK-ERP-012.
 *
 * Local-first: every mutation writes SQLite first, and records one Automerge
 * change per transaction as `pending` in crdt_changes. Pending changes are
 * replayed through `drainChangeOutbox` when a peer is reachable; island mode
 * simply leaves them pending. This module owns qtyOnHand: it changes only by
 * applying transactions here.
 */

import { and, asc, eq, inArray } from "drizzle-orm";
import type { ErpDb } from "../db/client.js";
import { crdtChanges, inventory, inventoryTransactions, lots } from "../db/schema.js";
import {
  InventoryTransactionSchema,
  LotSchema,
  type InventoryTransaction,
  type Lot,
} from "./schemas.js";
import {
  appendTransaction,
  applyRemoteChanges,
  changeHash,
  inventoryIdOfDoc,
  ledgerDocId,
  loadLedger,
  transactionsOf,
} from "./ledger.js";

export class InventoryItemNotFound extends Error {
  constructor(public readonly inventoryId: string) {
    super(`InventoryItemNotFound: ${inventoryId}`);
    this.name = "InventoryItemNotFound";
  }
}

export class NegativeStock extends Error {
  constructor(
    public readonly inventoryId: string,
    public readonly onHand: number,
    public readonly qty: number
  ) {
    super(`NegativeStock: ${inventoryId} has ${onHand}, transaction ${qty} would go below zero`);
    this.name = "NegativeStock";
  }
}

export class InvalidRemoteChange extends Error {
  constructor(detail: string) {
    super(`InvalidRemoteChange: ${detail}`);
    this.name = "InvalidRemoteChange";
  }
}

export type Tx = Parameters<Parameters<ErpDb["transaction"]>[0]>[0];

function storedChanges(db: ErpDb | Tx, docId: string): Uint8Array[] {
  return db
    .select({ change: crdtChanges.change })
    .from(crdtChanges)
    .where(eq(crdtChanges.docId, docId))
    .orderBy(asc(crdtChanges.seq))
    .all()
    .map((r) => new Uint8Array(r.change));
}

/**
 * Insert the row and move stock. Returns false when the id was already applied.
 * Local writes must keep stock >= 0. Remote history is accepted as fact: stock
 * is a sum, so order does not matter, and a negative total from concurrent
 * edits is a conflict to review, not a reason to drop transactions.
 */
function persistTransaction(tx: Tx, t: InventoryTransaction, enforceNonNegative: boolean): boolean {
  if (tx.select({ id: inventoryTransactions.id }).from(inventoryTransactions).where(eq(inventoryTransactions.id, t.id)).get()) {
    return false;
  }
  const item = tx.select().from(inventory).where(eq(inventory.id, t.inventoryId)).get();
  if (!item) throw new InventoryItemNotFound(t.inventoryId);
  const onHand = item.qtyOnHand + t.qty;
  if (enforceNonNegative && onHand < 0) throw new NegativeStock(t.inventoryId, item.qtyOnHand, t.qty);

  tx.insert(inventoryTransactions)
    .values({
      id: t.id,
      inventoryId: t.inventoryId,
      kind: t.kind,
      reason: t.reason,
      qty: t.qty,
      lotId: t.lotId ?? null,
      sourceRef: t.sourceRef ?? null,
      actorDid: t.actorDid,
      createdAt: t.createdAt,
    })
    .run();
  tx.update(inventory)
    .set({ qtyOnHand: onHand, updatedAt: t.createdAt })
    .where(eq(inventory.id, t.inventoryId))
    .run();
  return true;
}

export type ApplyOptions = {
  /** Lots created by the same operation (see assignLot). */
  lots?: Lot[];
  now?: Date;
};

/**
 * Apply local transactions atomically: stock rows, lot rows, and one pending
 * CRDT change per transaction. Any failure rolls back everything.
 * Transactions whose id was already applied are skipped (idempotent).
 * Returns the ids that were newly applied.
 */
export function applyInventoryTransactions(
  db: ErpDb,
  transactions: InventoryTransaction[],
  options: ApplyOptions = {}
): string[] {
  return db.transaction((tx) => applyInventoryTransactionsInTx(tx, transactions, options));
}

/**
 * Same as applyInventoryTransactions, but joins a transaction the caller already opened
 * (so other writes, such as a goods receipt, commit or roll back together with stock).
 */
export function applyInventoryTransactionsInTx(
  tx: Tx,
  transactions: InventoryTransaction[],
  options: ApplyOptions = {}
): string[] {
  const parsed = transactions.map((t) => InventoryTransactionSchema.parse(t));
  const parsedLots = (options.lots ?? []).map((l) => LotSchema.parse(l));
  const stamp = (options.now ?? new Date()).toISOString();
  {
    for (const lot of parsedLots) {
      tx.insert(lots)
        .values({
          lotId: lot.lotId,
          hubId: lot.hubId,
          inventoryId: lot.inventoryId,
          quantity: lot.quantity,
          unit: lot.unit,
          producedAt: lot.producedAt,
          expiresAt: lot.expiresAt ?? null,
          metadata: lot.metadata ? JSON.stringify(lot.metadata) : null,
          createdAt: stamp,
        })
        .onConflictDoNothing()
        .run();
    }

    const applied: string[] = [];
    for (const t of parsed) {
      if (!persistTransaction(tx, t, true)) continue;

      const docId = ledgerDocId(t.inventoryId);
      const { change } = appendTransaction(loadLedger(storedChanges(tx, docId)), t);
      tx.insert(crdtChanges)
        .values({
          docId,
          hash: changeHash(change),
          change: Buffer.from(change),
          origin: "local",
          status: "pending",
          createdAt: stamp,
        })
        .run();
      applied.push(t.id);
    }
    return applied;
  }
}

/**
 * Apply changes received from a peer. Remote data is untrusted: every new
 * transaction is validated, and must belong to the inventory item the document
 * is named for. Known changes are ignored. Returns the newly applied tx ids.
 */
export function receiveRemoteChanges(
  db: ErpDb,
  docId: string,
  changes: Uint8Array[],
  now: Date = new Date()
): string[] {
  const inventoryId = inventoryIdOfDoc(docId);
  if (!inventoryId) throw new InvalidRemoteChange(`unknown document id '${docId}'`);

  return db.transaction((tx) => {
    const before = loadLedger(storedChanges(tx, docId));
    let after;
    try {
      after = applyRemoteChanges(before, changes);
    } catch (err) {
      throw new InvalidRemoteChange(`change could not be applied (${(err as Error).message})`);
    }

    let incoming: InventoryTransaction[];
    try {
      incoming = transactionsOf(after);
    } catch (err) {
      throw new InvalidRemoteChange(`malformed transaction (${(err as Error).message})`);
    }
    for (const t of incoming) {
      if (t.inventoryId !== inventoryId) {
        throw new InvalidRemoteChange(`transaction ${t.id} belongs to '${t.inventoryId}', not '${inventoryId}'`);
      }
    }

    const known = new Set(
      tx.select({ hash: crdtChanges.hash }).from(crdtChanges).where(eq(crdtChanges.docId, docId)).all().map((r) => r.hash)
    );
    for (const change of changes) {
      const hash = changeHash(change);
      if (known.has(hash)) continue;
      known.add(hash);
      tx.insert(crdtChanges)
        .values({
          docId, hash, change: Buffer.from(change), origin: "remote", status: "applied",
          createdAt: now.toISOString(),
        })
        .run();
    }

    const applied: string[] = [];
    for (const t of incoming) {
      if (persistTransaction(tx, t, false)) applied.push(t.id);
    }
    return applied;
  });
}

export type OutboxChange = { docId: string; hash: string; change: Uint8Array };

/**
 * Replay pending local changes in order. Stops at the first failure so order is
 * preserved; remaining changes stay pending. Call on startup and on reconnect.
 */
export async function drainChangeOutbox(
  db: ErpDb,
  publish: (change: OutboxChange) => Promise<void>,
  now: () => Date = () => new Date()
): Promise<{ sent: number; failed: boolean }> {
  const pending = db
    .select()
    .from(crdtChanges)
    .where(and(eq(crdtChanges.origin, "local"), eq(crdtChanges.status, "pending")))
    .orderBy(asc(crdtChanges.seq))
    .all();

  let sent = 0;
  for (const row of pending) {
    try {
      await publish({ docId: row.docId, hash: row.hash, change: new Uint8Array(row.change) });
    } catch {
      return { sent, failed: true };
    }
    db.update(crdtChanges)
      .set({ status: "sent", sentAt: now().toISOString() })
      .where(and(eq(crdtChanges.seq, row.seq), inArray(crdtChanges.status, ["pending"])))
      .run();
    sent++;
  }
  return { sent, failed: false };
}

export function pendingChangeCount(db: ErpDb): number {
  return db
    .select({ seq: crdtChanges.seq })
    .from(crdtChanges)
    .where(and(eq(crdtChanges.origin, "local"), eq(crdtChanges.status, "pending")))
    .all().length;
}
