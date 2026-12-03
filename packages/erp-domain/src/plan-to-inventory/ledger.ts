/**
 * Inventory ledger CRDT — TASK-ERP-012.
 *
 * One Automerge document per inventory item. Transactions sit at the document
 * ROOT, keyed by transaction id. (A nested `txs` map would be created
 * concurrently by two replicas and one copy would win, hiding the other's
 * entries.) Merging two replicas is therefore a set-union of transactions,
 * and a transaction id can only ever hold one value.
 */

import { next as Automerge, type Doc } from "@automerge/automerge";
import { InventoryTransactionSchema, type InventoryTransaction } from "./schemas.js";

export type Ledger = Doc<Record<string, InventoryTransaction>>;

export const ledgerDocId = (inventoryId: string): string => `inventory:${inventoryId}`;

export function inventoryIdOfDoc(docId: string): string | null {
  return docId.startsWith("inventory:") ? docId.slice("inventory:".length) : null;
}

export function emptyLedger(): Ledger {
  return Automerge.init<Record<string, InventoryTransaction>>();
}

/** Build a ledger by applying stored changes in order. */
export function loadLedger(changes: Uint8Array[]): Ledger {
  if (changes.length === 0) return emptyLedger();
  return Automerge.applyChanges(emptyLedger(), changes)[0];
}

/** Add a transaction. Returns the new doc and the binary change to replicate. */
export function appendTransaction(
  doc: Ledger,
  tx: InventoryTransaction
): { doc: Ledger; change: Uint8Array } {
  const clean = JSON.parse(JSON.stringify(tx)) as InventoryTransaction; // Automerge rejects undefined
  if (clean.id in doc) {
    throw new Error("appendTransaction: transaction id already present in ledger");
  }
  const next = Automerge.change(doc, (d) => {
    d[clean.id] = clean;
  });
  const change = Automerge.getLastLocalChange(next);
  if (!change) throw new Error("appendTransaction: no change was produced");
  return { doc: next, change };
}

/** Apply remote changes. Returns the merged doc. Re-applying known changes is a no-op. */
export function applyRemoteChanges(doc: Ledger, changes: Uint8Array[]): Ledger {
  return Automerge.applyChanges(doc, changes)[0];
}

/** All transactions in a ledger, validated. Throws ZodError on a malformed entry. */
export function transactionsOf(doc: Ledger): InventoryTransaction[] {
  return Object.values(doc).map((t) => InventoryTransactionSchema.parse(t));
}

export function changeHash(change: Uint8Array): string {
  return Automerge.decodeChange(change).hash;
}
