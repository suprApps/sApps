// Conflict review (TASK-UI-012): one record at a time, shown by ConflictPanel in the shell.
// A view that has a record in conflict calls openConflict(record); the panel shows the two versions
// field by field and runs the record's own accept actions. Nothing is ever resolved without a person.
import { writable } from "svelte/store";
import type { Result } from "../services/domainApi.js";

/** What an accept action returns: ok, or why the Hub refused (shown in the panel). */
export type AcceptResult = Result<unknown>;

export type ConflictRecord = {
  id: string;
  /** e.g. "Unit price differs on SEED" */
  title: string;
  /** Column names for the two versions, e.g. "Your order and receipt" / "Supplier invoice INV-7". */
  localLabel: string;
  remoteLabel: string;
  /** Field label -> value as a person reads it. Same keys on both sides; a missing key shows "–". */
  localVersion: Record<string, string>;
  remoteVersion: Record<string, string>;
  /** What each choice does, in a few words, shown under its button. */
  localMeans: string;
  remoteMeans: string;
  onAcceptLocal: () => Promise<AcceptResult>;
  onAcceptRemote: () => Promise<AcceptResult>;
};

export const conflictStore = writable<{ open: boolean; record: ConflictRecord | null }>({ open: false, record: null });

export const openConflict = (record: ConflictRecord): void => conflictStore.set({ open: true, record });
export const closeConflict = (): void => conflictStore.set({ open: false, record: null });

export type DiffRow = { field: string; local: string; remote: string; differs: boolean };

/** Pure: one row per field (local order first, then fields only the remote has), marking the ones that differ. */
export function diffFields(local: Record<string, string>, remote: Record<string, string>): DiffRow[] {
  const fields = [...Object.keys(local), ...Object.keys(remote).filter((k) => !(k in local))];
  return fields.map((field) => {
    const l = local[field] ?? "–";
    const r = remote[field] ?? "–";
    return { field, local: l, remote: r, differs: l !== r };
  });
}
