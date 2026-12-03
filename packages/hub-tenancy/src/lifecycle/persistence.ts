// Hub lifecycle persistence — TASK-TEN-010
// Reads the stored status, applies the pure state machine, writes the result.
// The UPDATE is conditional on the status that was read, so two racing
// transitions cannot both succeed.

import { and, eq } from "drizzle-orm";
import { HubStatusSchema, VerticalSchema, type HubStatus, type Vertical } from "@sapps/shared-schemas";
import type { HubDb } from "../db/client.js";
import { hubs } from "../db/schema.js";
import { transition, InvalidLifecycleTransition } from "./stateMachine.js";

export class HubNotFound extends Error {
  constructor(public readonly hubId: string) {
    super(`HubNotFound: ${hubId}`);
    this.name = "HubNotFound";
  }
}

/** Concurrent writer changed the status between read and write. */
export class LifecycleConflict extends Error {
  constructor(public readonly hubId: string) {
    super(`LifecycleConflict: hub ${hubId} changed status during transition`);
    this.name = "LifecycleConflict";
  }
}

export function getHubStatus(db: HubDb, hubId: string): HubStatus {
  const row = db.select({ status: hubs.status }).from(hubs).where(eq(hubs.hubId, hubId)).get();
  if (!row) throw new HubNotFound(hubId);
  return HubStatusSchema.parse(row.status);
}

/** The public side of a Hub record: what other Hubs may be told. Nothing about seats, billing or agents. */
export type HubPublicProfile = { hubId: string; did: string; name: string; vertical: Vertical; status: HubStatus };

/** The Hub's public identity and lifecycle state, or null when there is no such record. Throws if the stored row is corrupt. */
export function getHubPublicProfile(db: HubDb, hubId: string): HubPublicProfile | null {
  const row = db.select({ hubId: hubs.hubId, did: hubs.did, name: hubs.name, vertical: hubs.vertical, status: hubs.status })
    .from(hubs).where(eq(hubs.hubId, hubId)).get();
  if (!row) return null;
  return { hubId: row.hubId, did: row.did, name: row.name, vertical: VerticalSchema.parse(row.vertical), status: HubStatusSchema.parse(row.status) };
}

export type HubStatusChange = { hubId: string; from: HubStatus; to: HubStatus };
type StatusListener = (change: HubStatusChange) => void;
const statusListeners = new WeakMap<object, Set<StatusListener>>();

/**
 * Be told whenever a Hub's status changes through `transitionHubStatus` (which `activateHub` uses) on this
 * database object. Called after the change is saved, once per change. A listener that throws is ignored:
 * it can neither undo the change nor stop other listeners. Returns a function that removes the listener.
 * Changes made by raw SQL, or through a second connection to the same file, are not reported.
 */
export function onHubStatusChange(db: HubDb, listener: StatusListener): () => void {
  let set = statusListeners.get(db);
  if (!set) statusListeners.set(db, (set = new Set()));
  set.add(listener);
  return () => void set!.delete(listener);
}

/**
 * Persist a lifecycle transition.
 * Throws HubNotFound, InvalidLifecycleTransition, or LifecycleConflict.
 * On any throw, the stored row is unchanged.
 */
export function transitionHubStatus(
  db: HubDb,
  hubId: string,
  to: HubStatus,
  now: Date = new Date()
): HubStatus {
  let change: HubStatusChange | undefined;
  const status = db.transaction((tx) => {
    const row = tx.select().from(hubs).where(eq(hubs.hubId, hubId)).get();
    if (!row) throw new HubNotFound(hubId);

    const from = HubStatusSchema.parse(row.status);
    const next = transition({ status: from, updatedAt: row.updatedAt }, from, to, now);

    const result = tx
      .update(hubs)
      .set({ status: next.status, updatedAt: next.updatedAt })
      .where(and(eq(hubs.hubId, hubId), eq(hubs.status, from)))
      .run();
    if (result.changes !== 1) throw new LifecycleConflict(hubId);

    change = { hubId, from, to: next.status };
    return next.status;
  });

  // After the commit: a listener sees the saved state, and cannot affect the transition.
  if (change) {
    for (const listener of [...(statusListeners.get(db) ?? [])]) {
      try { listener(change); } catch { /* ignored on purpose */ }
    }
  }
  return status;
}

export { InvalidLifecycleTransition };
