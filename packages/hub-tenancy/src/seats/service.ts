// Seat roster service (SQLite) — TASK-TEN-012
//
// Seat occupancy rule: a seat is held by every `active` user, and by a user
// deactivated during the CURRENT billing month. It frees when the month
// changes, so deactivate-then-reinvite cannot be used to exceed the cap.
// Consumers are not roster members and never occupy a seat.

import { and, eq, or, sql } from "drizzle-orm";
import type { HubDb } from "../db/client.js";
import { hubs, hubUsers } from "../db/schema.js";
import { HubNotFound } from "../lifecycle/persistence.js";
import { HubUserSchema, HubRoleSchema, type HubRole } from "./roster.js";
import { checkSeatCap } from "./enforcement.js";
import { z } from "zod";

export class HubNotWritable extends Error {
  constructor(public readonly hubId: string, public readonly status: string) {
    super(`HubNotWritable: hub ${hubId} is '${status}'; roster changes are not allowed`);
    this.name = "HubNotWritable";
  }
}

export class UserAlreadyOnRoster extends Error {
  constructor(public readonly did: string) {
    super(`UserAlreadyOnRoster: ${did}`);
    this.name = "UserAlreadyOnRoster";
  }
}

export class UserNotFound extends Error {
  constructor(public readonly did: string) {
    super(`UserNotFound: ${did}`);
    this.name = "UserNotFound";
  }
}

const InviteParamsSchema = z.object({
  did: HubUserSchema.shape.did,
  name: HubUserSchema.shape.name,
  role: HubRoleSchema,
});
export type InviteParams = { did: string; name: string; role: HubRole };

/** Billing month key, e.g. "2026-12" (UTC). */
export function billingMonthOf(d: Date): string {
  return d.toISOString().slice(0, 7);
}

/** Seats currently occupied: active users plus users deactivated this billing month. */
export function getActiveCount(db: HubDb, hubId: string, now: Date = new Date()): number {
  const month = billingMonthOf(now);
  const row = db
    .select({ n: sql<number>`count(*)` })
    .from(hubUsers)
    .where(
      and(
        eq(hubUsers.hubId, hubId),
        or(
          eq(hubUsers.status, "active"),
          and(
            eq(hubUsers.status, "deactivated"),
            sql`substr(${hubUsers.deactivatedAt}, 1, 7) = ${month}`
          )
        )
      )
    )
    .get();
  return row?.n ?? 0;
}

/** An active roster member of the Hub, or null (not on the roster, another Hub's user, or deactivated). */
export function getActiveHubUser(db: HubDb, hubId: string, did: string): { did: string; role: HubRole } | null {
  const row = db
    .select({ did: hubUsers.did, role: hubUsers.role })
    .from(hubUsers)
    .where(and(eq(hubUsers.did, did), eq(hubUsers.hubId, hubId), eq(hubUsers.status, "active")))
    .get();
  return row ? { did: row.did, role: HubRoleSchema.parse(row.role) } : null;
}

/** The roster name of a Hub user, active or not (an audit record outlives the seat), or null. */
export function getHubUserName(db: HubDb, hubId: string, did: string): string | null {
  return db.select({ name: hubUsers.name }).from(hubUsers)
    .where(and(eq(hubUsers.did, did), eq(hubUsers.hubId, hubId))).get()?.name ?? null;
}

export class OwnerAlreadySet extends Error {
  constructor(public readonly hubId: string) {
    super(`OwnerAlreadySet: hub ${hubId} already has users; the first owner is set only once`);
    this.name = "OwnerAlreadySet";
  }
}

const OwnerParamsSchema = z.object({ did: HubUserSchema.shape.did, name: HubUserSchema.shape.name });

/**
 * Make the first owner of a Hub. Write-once: only while the Hub has no users at all, and at most one
 * bootstrap user per Hub ever (also a unique index in the database). Allowed for a `draft` or
 * `active` Hub. No seat check: a draft Hub is not billed, and activation needs a seat block, which
 * covers the owner. Throws HubNotFound, HubNotWritable, OwnerAlreadySet. Nothing is written on failure.
 */
export function bootstrapOwner(db: HubDb, hubId: string, params: { did: string; name: string }, now: Date = new Date()): void {
  const { did, name } = OwnerParamsSchema.parse(params);
  db.transaction((tx) => {
    const hub = tx.select().from(hubs).where(eq(hubs.hubId, hubId)).get();
    if (!hub) throw new HubNotFound(hubId);
    if (hub.status !== "draft" && hub.status !== "active") throw new HubNotWritable(hubId, hub.status);
    if (tx.select({ did: hubUsers.did }).from(hubUsers).where(eq(hubUsers.hubId, hubId)).get()) throw new OwnerAlreadySet(hubId);
    if (tx.select({ did: hubUsers.did }).from(hubUsers).where(eq(hubUsers.did, did)).get()) throw new UserAlreadyOnRoster(did);
    tx.insert(hubUsers).values({ did, hubId, name, role: "owner", status: "active", bootstrap: true, addedAt: now.toISOString() }).run();
  });
}

/**
 * Add a business user. Throws HubNotFound, HubNotWritable, SeatLimitExceeded,
 * or UserAlreadyOnRoster. Nothing is written on failure.
 */
export function inviteUser(
  db: HubDb,
  hubId: string,
  params: InviteParams,
  now: Date = new Date()
): void {
  const { did, name, role } = InviteParamsSchema.parse(params);

  db.transaction((tx) => {
    const hub = tx.select().from(hubs).where(eq(hubs.hubId, hubId)).get();
    if (!hub) throw new HubNotFound(hubId);
    if (hub.status === "suspended" || hub.status === "terminated") {
      throw new HubNotWritable(hubId, hub.status);
    }

    const existing = tx.select().from(hubUsers).where(eq(hubUsers.did, did)).get();
    if (existing) throw new UserAlreadyOnRoster(did);

    checkSeatCap(getActiveCount(tx as unknown as HubDb, hubId, now), hub.seatBlocksPurchased);

    tx.insert(hubUsers)
      .values({
        did,
        hubId,
        name,
        role,
        status: "active",
        bootstrap: false,
        addedAt: now.toISOString(),
      })
      .run();
  });
}

/**
 * Deactivate a user. The seat stays occupied until the billing month changes.
 * Deactivating an already-deactivated user is a no-op.
 */
export function deactivateUser(
  db: HubDb,
  hubId: string,
  did: string,
  now: Date = new Date()
): void {
  const user = db
    .select()
    .from(hubUsers)
    .where(and(eq(hubUsers.did, did), eq(hubUsers.hubId, hubId)))
    .get();
  if (!user) throw new UserNotFound(did);
  if (user.status === "deactivated") return;

  db.update(hubUsers)
    .set({ status: "deactivated", deactivatedAt: now.toISOString() })
    .where(and(eq(hubUsers.did, did), eq(hubUsers.hubId, hubId), eq(hubUsers.status, "active")))
    .run();
}
