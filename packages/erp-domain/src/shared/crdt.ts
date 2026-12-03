/**
 * CRDT (Automerge) document helpers for cross-Hub state replication.
 *
 * Each Hub record type (Order, PO, Inventory Item) is wrapped in an
 * Automerge document. Changes are applied as Automerge patches and
 * replicated via the P2P layer.
 *
 * TASK-ERP-001
 */

import { next as Automerge, type Doc } from '@automerge/automerge';

/** Wrapper type for an Automerge-backed domain object. */
export type CRDTDoc<T> = Doc<T>;

/**
 * Initialize a new Automerge document from a plain object.
 * Returns the CRDT-backed version.
 */
export function initCRDT<T extends Record<string, unknown>>(initial: T): CRDTDoc<T> {
  return Automerge.from<T>(initial);
}

/**
 * Apply a change function to an Automerge document.
 * Returns the new document state.
 */
export function changeCRDT<T>(
  doc: CRDTDoc<T>,
  fn: (draft: T) => void
): CRDTDoc<T> {
  return Automerge.change(doc, fn);
}

/**
 * Merge two Automerge documents (conflict-free).
 * Used when receiving a remote update.
 */
export function mergeCRDT<T>(
  local: CRDTDoc<T>,
  remote: CRDTDoc<T>
): CRDTDoc<T> {
  return Automerge.merge(local, remote);
}

/**
 * Serialize an Automerge document to binary for network transmission.
 */
export function saveCRDT<T>(doc: CRDTDoc<T>): Uint8Array {
  return Automerge.save(doc);
}

/**
 * Deserialize binary into an Automerge document.
 */
export function loadCRDT<T>(bytes: Uint8Array): CRDTDoc<T> {
  return Automerge.load<T>(bytes);
}
