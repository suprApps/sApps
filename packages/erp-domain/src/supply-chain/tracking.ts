/**
 * Supply-chain tracking logic — TASK-ERP-051.
 *
 * Every shipment has a custody log numbered 1, 2, 3 ... with no gaps. Events
 * arrive from other Hubs in any order:
 *   - the next number is appended to shipment_events (append-only);
 *   - a later number waits in pending_custody_events and is moved in, in order,
 *     as soon as the missing numbers arrive;
 *   - nothing is ever applied out of order.
 *
 * Trust model: `senderDid` is the sender verified by the P2P layer. Identity
 * comes from it, never from the payload. An event must be reported by its sender
 * (`event.fromHub === senderDid`), and an event after the first may only be
 * appended by a Hub that is already in the chain: the dispatcher, or a Hub named
 * as `toHub` (the next custodian) by an earlier event.
 */

import { and, asc, count, eq, max } from "drizzle-orm";
import { z } from "zod";
import type { B2BTransaction } from "@sapps/shared-schemas";
import type { ErpDb } from "../db/client.js";
import { pendingCustodyEvents, shipmentEvents } from "../db/schema.js";
import type { B2BModuleHandler, InboundB2BMessage } from "../shared/b2bHandler.js";
import type { B2BCommandBus } from "../procure-to-pay/service.js";
import {
  CustodyChainSchema, ShipmentEventSchema, custodyParties,
  type CustodyChain, type ShipmentEvent, type ShipmentEventKind,
} from "./schemas.js";

// ── Errors ────────────────────────────────────────────────────────────────────

export class InvalidCustodyEvent extends Error {
  constructor(public readonly reasons: string[]) {
    super(`InvalidCustodyEvent: ${reasons.join("; ")}`);
    this.name = "InvalidCustodyEvent";
  }
}

/** Same shipment and sequence number as a stored or queued event, but different content. */
export class ConflictingCustodyEvent extends Error {
  constructor(public readonly shipmentId: string, public readonly sequenceNumber: number) {
    super(`ConflictingCustodyEvent: shipment ${shipmentId} #${sequenceNumber} differs from the stored event`);
    this.name = "ConflictingCustodyEvent";
  }
}

export class PendingQueueFull extends Error {
  constructor(public readonly scope: "shipment" | "sender") {
    super(`PendingQueueFull: too many queued custody events for this ${scope}`);
    this.name = "PendingQueueFull";
  }
}

/** Also thrown for an unknown shipment, so a non-party cannot learn that it exists. */
export class UnauthorizedCustodyQuery extends Error {
  constructor(public readonly shipmentId: string, public readonly requestingHub: string) {
    super(`UnauthorizedCustodyQuery: ${requestingHub} is not party to shipment ${shipmentId}`);
    this.name = "UnauthorizedCustodyQuery";
  }
}

export class ShipmentStateError extends Error {
  constructor(detail: string) {
    super(`ShipmentStateError: ${detail}`);
    this.name = "ShipmentStateError";
  }
}

// ── Limits and hooks ─────────────────────────────────────────────────────────

export const DEFAULT_LIMITS = { maxGap: 1_000, maxPendingPerShipment: 100, maxPendingPerSender: 1_000 };
export type CustodyLimits = typeof DEFAULT_LIMITS;

export interface CustodyEventEmitter {
  emit(event: "CustodyEventPending", payload: { shipmentId: string; sequenceNumber: number }): void;
  emit(event: "CustodyChainUpdated", payload: { shipmentId: string; latestSeq: number }): void;
}

// ── Rows <-> events ──────────────────────────────────────────────────────────

type EventRow = typeof shipmentEvents.$inferSelect;
type PendingRow = typeof pendingCustodyEvents.$inferSelect;

const toEvent = (r: EventRow | PendingRow): ShipmentEvent =>
  ShipmentEventSchema.parse({
    id: r.id, shipmentId: r.shipmentId, sequenceNumber: r.sequenceNumber, transactionId: r.transactionId,
    fromHub: r.fromHub, toHub: r.toHub, eventKind: r.eventKind, signedBy: r.signedBy, occurredAt: r.occurredAt,
    ...(r.location !== null ? { location: r.location } : {}),
  });

const sameEvent = (a: ShipmentEvent, b: ShipmentEvent): boolean =>
  a.id === b.id && a.shipmentId === b.shipmentId && a.sequenceNumber === b.sequenceNumber &&
  a.transactionId === b.transactionId && a.fromHub === b.fromHub && a.toHub === b.toHub &&
  a.eventKind === b.eventKind && a.occurredAt === b.occurredAt && a.signedBy === b.signedBy &&
  (a.location ?? null) === (b.location ?? null);

type Conn = ErpDb | Parameters<Parameters<ErpDb["transaction"]>[0]>[0];

function storedEvents(db: Conn, shipmentId: string): ShipmentEvent[] {
  return db.select().from(shipmentEvents).where(eq(shipmentEvents.shipmentId, shipmentId))
    .orderBy(asc(shipmentEvents.sequenceNumber)).all().map(toEvent);
}

function insertEvent(db: Conn, e: ShipmentEvent, at: string): void {
  db.insert(shipmentEvents).values({
    id: e.id, shipmentId: e.shipmentId, sequenceNumber: e.sequenceNumber, transactionId: e.transactionId,
    fromHub: e.fromHub, toHub: e.toHub, eventKind: e.eventKind, location: e.location ?? null,
    signedBy: e.signedBy, occurredAt: e.occurredAt, createdAt: at,
  }).run();
}

/** Hubs allowed to extend a chain: the dispatcher plus every named next custodian. */
function authorisedReporters(chain: readonly ShipmentEvent[]): Set<string> {
  const set = new Set<string>();
  if (chain[0]) set.add(chain[0].fromHub);
  for (const e of chain) set.add(e.toHub);
  return set;
}

// ── B2B messages ─────────────────────────────────────────────────────────────

export function buildShipmentEventMessage(
  event: ShipmentEvent,
  ctx: { fromHubDid: string; toHubDid: string; vertical: B2BTransaction["vertical"]; now: Date }
): B2BTransaction {
  return {
    "@context": "https://sApps.io/vocab/v1",
    type: "B2BTransaction",
    transactionId: event.transactionId,
    fromHub: ctx.fromHubDid,
    toHub: ctx.toHubDid,
    vertical: ctx.vertical,
    module: "SupplyChain",
    payload: { kind: "ShipmentEvent", event },
    signedBy: `${ctx.fromHubDid}#${ctx.fromHubDid.slice("did:key:".length)}`,
    timestamp: ctx.now.toISOString(),
  };
}

// ── Local events: dispatchShipment, reportShipmentEvent ──────────────────────

export type LocalDeps = {
  bus: B2BCommandBus;
  /** This Hub. */
  myDid: string;
  vertical: B2BTransaction["vertical"];
  newId: () => string;
  now?: () => Date;
};

export type ShipmentEventParams = {
  /** The next custodian or destination. */
  toHub: string;
  location?: string;
  occurredAt?: string;
};

function recordLocal(
  db: ErpDb,
  shipmentId: string,
  kind: ShipmentEventKind,
  params: ShipmentEventParams,
  deps: LocalDeps
): ShipmentEvent {
  const now = (deps.now ?? (() => new Date()))();
  const keyRef = `${deps.myDid}#${deps.myDid.slice("did:key:".length)}`;

  const { event, recipients } = db.transaction((tx) => {
    const chain = storedEvents(tx, shipmentId);
    const first = kind === "dispatched";
    if (first && chain.length > 0) throw new ShipmentStateError(`shipment ${shipmentId} is already dispatched`);
    if (!first && chain.length === 0) throw new ShipmentStateError(`shipment ${shipmentId} has not been dispatched`);
    if (!first && !authorisedReporters(chain).has(deps.myDid)) {
      throw new ShipmentStateError("this Hub is not in the custody chain of the shipment");
    }

    const event = ShipmentEventSchema.parse({
      id: deps.newId(), shipmentId, sequenceNumber: chain.length + 1, transactionId: deps.newId(),
      fromHub: deps.myDid, toHub: params.toHub, eventKind: kind, signedBy: keyRef,
      occurredAt: params.occurredAt ?? now.toISOString(),
      ...(params.location !== undefined ? { location: params.location } : {}),
    });
    insertEvent(tx, event, now.toISOString());

    const parties = new Set(custodyParties(CustodyChainSchema.parse({ shipmentId, events: [...chain, event] })));
    parties.delete(deps.myDid);
    return { event, recipients: [...parties].sort() };
  });

  // The event is stored. Tell every other Hub in the chain.
  for (const to of recipients) {
    deps.bus.emit("B2BSendRequested", {
      toHubDID: to,
      message: buildShipmentEventMessage(event, { fromHubDid: deps.myDid, toHubDid: to, vertical: deps.vertical, now }),
    });
  }
  return event;
}

/** Create event 1 (`dispatched`) for a new shipment and send it to the next custodian. */
export function dispatchShipment(db: ErpDb, shipmentId: string, params: ShipmentEventParams, deps: LocalDeps): ShipmentEvent {
  return recordLocal(db, shipmentId, "dispatched", params, deps);
}

/** Append this Hub's next event (in_transit, received, exception) and send it to the other parties. */
export function reportShipmentEvent(
  db: ErpDb,
  shipmentId: string,
  kind: Exclude<ShipmentEventKind, "dispatched">,
  params: ShipmentEventParams,
  deps: LocalDeps
): ShipmentEvent {
  return recordLocal(db, shipmentId, kind, params, deps);
}

// ── receiveShipmentEvent ─────────────────────────────────────────────────────

export type ReceiveResult = {
  outcome: "appended" | "queued" | "duplicate";
  /** Sequence numbers moved from the pending queue into the chain by this event. */
  resolved: number[];
  /** Queued events that were dropped because their sender was not allowed to extend the chain. */
  rejected: number[];
  latestSeq: number;
};

export type ReceiveCtx = {
  myDid: string;
  now?: Date;
  events?: CustodyEventEmitter;
  limits?: Partial<CustodyLimits>;
};

const EventPayload = z.object({ kind: z.literal("ShipmentEvent"), event: z.unknown() });

export function receiveShipmentEvent(db: ErpDb, senderDid: string, payload: unknown, ctx: ReceiveCtx): ReceiveResult {
  const limits = { ...DEFAULT_LIMITS, ...ctx.limits };
  const now = (ctx.now ?? new Date()).toISOString();

  const wrapper = EventPayload.safeParse(payload);
  if (!wrapper.success) throw new InvalidCustodyEvent(["payload is not a ShipmentEvent"]);
  const parsed = ShipmentEventSchema.safeParse(wrapper.data.event);
  if (!parsed.success) throw new InvalidCustodyEvent(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  const e = parsed.data;

  if (e.fromHub !== senderDid) throw new InvalidCustodyEvent(["event.fromHub is not the sender"]);

  const result = db.transaction((tx): ReceiveResult => {
    const chain = storedEvents(tx, e.shipmentId);
    const last = chain.length;

    // Already have this sequence number?
    const have = chain[e.sequenceNumber - 1];
    if (have) {
      if (sameEvent(have, e)) return { outcome: "duplicate", resolved: [], rejected: [], latestSeq: last };
      throw new ConflictingCustodyEvent(e.shipmentId, e.sequenceNumber);
    }
    // The same B2B transaction id may not carry a different event.
    const sameTx = tx.select({ id: shipmentEvents.id }).from(shipmentEvents).where(eq(shipmentEvents.transactionId, e.transactionId)).get();
    if (sameTx) throw new ConflictingCustodyEvent(e.shipmentId, e.sequenceNumber);

    if (e.sequenceNumber === last + 1) {
      if (last === 0 && e.toHub !== ctx.myDid) {
        throw new InvalidCustodyEvent(["the first event of a shipment must be addressed to this Hub"]);
      }
      if (last > 0 && !authorisedReporters(chain).has(senderDid)) {
        throw new InvalidCustodyEvent(["sender is not in the custody chain"]);
      }
      insertEvent(tx, e, now);
      const { resolved, rejected } = resolvePending(tx, e.shipmentId, [...chain, e], now);
      return { outcome: "appended", resolved, rejected, latestSeq: last + 1 + resolved.length };
    }

    // A gap: queue it.
    if (e.sequenceNumber > last + 1 + limits.maxGap) throw new InvalidCustodyEvent(["sequence number is too far ahead"]);

    const queued = tx.select().from(pendingCustodyEvents)
      .where(and(eq(pendingCustodyEvents.shipmentId, e.shipmentId), eq(pendingCustodyEvents.sequenceNumber, e.sequenceNumber))).get();
    if (queued) {
      if (sameEvent(toEvent(queued), e)) return { outcome: "duplicate", resolved: [], rejected: [], latestSeq: last };
      throw new ConflictingCustodyEvent(e.shipmentId, e.sequenceNumber);
    }
    const perShipment = tx.select({ n: count() }).from(pendingCustodyEvents).where(eq(pendingCustodyEvents.shipmentId, e.shipmentId)).get()!.n;
    if (perShipment >= limits.maxPendingPerShipment) throw new PendingQueueFull("shipment");
    const perSender = tx.select({ n: count() }).from(pendingCustodyEvents).where(eq(pendingCustodyEvents.fromHub, senderDid)).get()!.n;
    if (perSender >= limits.maxPendingPerSender) throw new PendingQueueFull("sender");

    tx.insert(pendingCustodyEvents).values({
      id: e.id, shipmentId: e.shipmentId, sequenceNumber: e.sequenceNumber, transactionId: e.transactionId,
      fromHub: e.fromHub, toHub: e.toHub, eventKind: e.eventKind, location: e.location ?? null,
      signedBy: e.signedBy, occurredAt: e.occurredAt, queuedAt: now,
    }).run();
    return { outcome: "queued", resolved: [], rejected: [], latestSeq: last };
  });

  if (result.outcome === "queued") {
    ctx.events?.emit("CustodyEventPending", { shipmentId: e.shipmentId, sequenceNumber: e.sequenceNumber });
  } else if (result.outcome === "appended") {
    ctx.events?.emit("CustodyChainUpdated", { shipmentId: e.shipmentId, latestSeq: result.latestSeq });
  }
  return result;
}

/** Move queued events into the chain, in order, while the next number is available. */
function resolvePending(tx: Conn, shipmentId: string, chain: ShipmentEvent[], now: string): { resolved: number[]; rejected: number[] } {
  const resolved: number[] = [];
  const rejected: number[] = [];
  const working = [...chain];

  for (;;) {
    const next = tx.select().from(pendingCustodyEvents)
      .where(and(eq(pendingCustodyEvents.shipmentId, shipmentId), eq(pendingCustodyEvents.sequenceNumber, working.length + 1))).get();
    if (!next) break;
    const ev = toEvent(next);
    tx.delete(pendingCustodyEvents).where(eq(pendingCustodyEvents.id, next.id)).run();

    if (!authorisedReporters(working).has(ev.fromHub)) {
      rejected.push(ev.sequenceNumber); // dropped; the slot stays open for a valid event
      break;
    }
    insertEvent(tx, ev, now);
    working.push(ev);
    resolved.push(ev.sequenceNumber);
  }
  return { resolved, rejected };
}

// ── queryCustodyChain ────────────────────────────────────────────────────────

/**
 * The full chain of custody, for a Hub that is party to it. Queued (not yet
 * contiguous) events are not part of the chain. Throws UnauthorizedCustodyQuery
 * for a non-party and for an unknown shipment alike.
 */
export function queryCustodyChain(db: ErpDb, shipmentId: string, requestingHub: string): CustodyChain {
  const events = storedEvents(db, shipmentId);
  if (events.length === 0) throw new UnauthorizedCustodyQuery(shipmentId, requestingHub);
  const chain = CustodyChainSchema.parse({ shipmentId, events });
  if (!custodyParties(chain).includes(requestingHub)) throw new UnauthorizedCustodyQuery(shipmentId, requestingHub);
  return chain;
}

export function pendingCustodyCount(db: ErpDb, shipmentId: string): number {
  return db.select({ n: count() }).from(pendingCustodyEvents).where(eq(pendingCustodyEvents.shipmentId, shipmentId)).get()!.n;
}

export function latestSequence(db: ErpDb, shipmentId: string): number {
  return db.select({ m: max(shipmentEvents.sequenceNumber) }).from(shipmentEvents)
    .where(eq(shipmentEvents.shipmentId, shipmentId)).get()?.m ?? 0;
}

// ── Router handler ───────────────────────────────────────────────────────────

/** Handler for module `SupplyChain`, for startB2BRouter. */
export function createSupplyChainHandler(db: ErpDb, ctx: Omit<ReceiveCtx, "now"> & { now?: () => Date }): B2BModuleHandler {
  return (message: InboundB2BMessage) => {
    const kind = (message.payload as { kind?: unknown } | null)?.kind;
    if (kind !== "ShipmentEvent") throw new InvalidCustodyEvent([`unknown SupplyChain message kind '${String(kind)}'`]);
    receiveShipmentEvent(db, message.fromHub, message.payload, { ...ctx, now: ctx.now?.() });
  };
}
