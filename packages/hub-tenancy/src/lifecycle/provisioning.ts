// Hub provisioning flow — TASK-TEN-011
// createHub: issue a DID, insert a `draft` hub.
// activateHub: draft -> active, only when at least one seat block is purchased.
//
// hub-tenancy does not import p2p-core. The DID source and the event bus are
// injected, so this module has no transport or key-handling code.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { VerticalSchema, type Vertical } from "@sapps/shared-schemas";
import { z } from "zod";
import type { HubDb } from "../db/client.js";
import { hubs, seatPurchaseEvents } from "../db/schema.js";
import { transitionHubStatus, HubNotFound } from "./persistence.js";

export type DidIssuer = () => { did: string };

export type HubActivatedEvent = { hubId: string; did: string };

/** Minimal bus surface; p2p-core's EventBus is compatible once 'HubActivated' is declared. */
export interface HubEventEmitter {
  emit(event: "HubActivated", payload: HubActivatedEvent): void;
}

export class SeatBlockRequired extends Error {
  constructor(public readonly hubId: string) {
    super(`SeatBlockRequired: hub ${hubId} needs at least 1 purchased seat block to activate`);
    this.name = "SeatBlockRequired";
  }
}

const CreateHubParamsSchema = z.object({
  name: z.string().trim().min(1).max(100),
  vertical: VerticalSchema,
});

export type CreateHubParams = {
  name: string;
  vertical: Vertical;
};

export type CreateHubDeps = {
  issueDid: DidIssuer;
  now?: Date;
  newId?: () => string;
};

export type HubRecord = typeof hubs.$inferSelect;

export function createHub(db: HubDb, params: CreateHubParams, deps: CreateHubDeps): HubRecord {
  const { name, vertical } = CreateHubParamsSchema.parse(params);
  const { did } = deps.issueDid();
  if (!did.startsWith("did:")) throw new Error("createHub: issued DID is invalid");

  const ts = (deps.now ?? new Date()).toISOString();
  const row = {
    hubId: (deps.newId ?? randomUUID)(),
    did,
    name,
    vertical,
    status: "draft",
    seatBlocksPurchased: 0,
    createdAt: ts,
    updatedAt: ts,
  };
  db.insert(hubs).values(row).run();
  return row;
}

export type OnboardingState = {
  status: HubRecord["status"];
  vertical: Vertical;
  seatBlocksPurchased: number;
  /** A purchase is waiting for its Seednode ACK right now. */
  purchasePending: boolean;
};

/** What the onboarding wizard needs to know, or null when there is no such Hub. Read-only. */
export function getOnboardingState(db: HubDb, hubId: string): OnboardingState | null {
  const hub = db.select().from(hubs).where(eq(hubs.hubId, hubId)).get();
  if (!hub) return null;
  const pending = db.select({ id: seatPurchaseEvents.id }).from(seatPurchaseEvents)
    .where(and(eq(seatPurchaseEvents.hubId, hubId), eq(seatPurchaseEvents.status, "pending"))).get();
  return { status: hub.status, vertical: VerticalSchema.parse(hub.vertical), seatBlocksPurchased: hub.seatBlocksPurchased, purchasePending: pending !== undefined };
}

/**
 * Activate a draft hub. Throws HubNotFound, SeatBlockRequired,
 * or InvalidLifecycleTransition. Emits HubActivated only after the write commits.
 */
export function activateHub(
  db: HubDb,
  hubId: string,
  deps: { bus?: HubEventEmitter; now?: Date } = {}
): HubRecord {
  const before = db.select().from(hubs).where(eq(hubs.hubId, hubId)).get();
  if (!before) throw new HubNotFound(hubId);
  // Seat blocks only ever increase, so this check cannot go stale before the
  // status write below, which is itself atomic and conditional.
  if (before.seatBlocksPurchased < 1) throw new SeatBlockRequired(hubId);

  transitionHubStatus(db, hubId, "active", deps.now);
  const hub = db.select().from(hubs).where(eq(hubs.hubId, hubId)).get()!;

  deps.bus?.emit("HubActivated", { hubId: hub.hubId, did: hub.did });
  return hub;
}
