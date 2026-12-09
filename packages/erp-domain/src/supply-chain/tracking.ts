/**
 * Supply-chain tracking logic â€” TASK-ERP-051.
 *
 * Every shipment has a custody log numbered 1, 2, 3 ... with no gaps. Events
 * arrive from other Hubs in any order:
 *   - the next number is appended to shipment_events (append-only);
 *   - a later number waits in pending_custody_events and is moved in, in order,
 *     as soon as the missing numbers arrive;
 *   - nothing is ever applied out of order.
 *
 * Trust model. Each event is signed by the Hub that reports it, so an event proves
 * itself no matter who delivers it. That is what lets a Hub forward earlier events
 * (`ShipmentHistory`) to a newly named custodian without being able to forge them.
 *   - Signing and verifying are injected (`sign`, `verify`); erp-domain holds no keys.
 *   - An event is accepted only if `signature` verifies for `event.fromHub` and
 *     `signedBy` names that same Hub.
 *   - An event after the first may only be reported by a Hub already in the chain:
 *     the dispatcher, or a Hub named as `toHub` (the next custodian) by an earlier event.
 *   - A shipment is kept only if this Hub is party to it (reporter or named in any event).
 */

import { and, asc, count, eq, max } from "drizzle-orm";
import { z } from "zod";
import type { B2BTransaction } from "@sapps/shared-schemas";
import type { ErpDb } from "../db/client.js";
import { pendingCustodyEvents, shipmentEvents } from "../db/schema.js";
import type { B2BModuleHandler, InboundB2BMessage } from "../shared/b2bHandler.js";
import type { B2BCommandBus } from "../procure-to-pay/service.js";
import {
  CustodyChainSchema, ShipmentEventSchema, custodyEventSigningInput, custodyParties, signerDidOf,
  type CustodyChain, type ShipmentEvent, type ShipmentEventKind,
} from "./schemas.js";

// â”€â”€ Errors â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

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
  constructor(public readonly scope: "shipment" | "reporter" | "total") {
    super(`PendingQueueFull: too many queued custody events (${scope})`);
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

// â”€â”€ Limits, hooks, crypto â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export const DEFAULT_LIMITS = {
  maxGap: 1_000,
  maxPendingPerShipment: 100,
  maxPendingPerReporter: 1_000,
  maxPendingTotal: 10_000,
  maxHistoryEvents: 1_000,
};
export type CustodyLimits = typeof DEFAULT_LIMITS;

export interface CustodyEventEmitter {
  emit(event: "CustodyEventPending", payload: { shipmentId: string; sequenceNumber: number }): void;
  emit(event: "CustodyChainUpdated", payload: { shipmentId: string; latestSeq: number }): void;
}

/** Sign `message` with this Hub's key; returns the signature string. */
export type CustodySigner = (message: string) => string;
/** True when `signature` is `did`'s signature over `message`. Must not throw. */
export type CustodyVerifier = (did: string, message: string, signature: string) => boolean;

// â”€â”€ Rows <-> events â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

type EventRow = typeof shipmentEvents.$inferSelect;
type PendingRow = typeof pendingCustodyEvents.$inferSelect;

const toEvent = (r: EventRow | PendingRow): ShipmentEvent =>
  ShipmentEventSchema.parse({
    id: r.id, shipmentId: r.shipmentId, sequenceNumber: r.sequenceNumber, transactionId: r.transactionId,
    fromHub: r.fromHub, toHub: r.toHub, eventKind: r.eventKind, signedBy: r.signedBy, signature: r.signature,
    occurredAt: r.occurredAt,
    ...(r.location !== null ? { location: r.location } : {}),
  });

const sameEvent = (a: ShipmentEvent, b: ShipmentEvent): boolean =>
  a.id === b.id && a.shipmentId === b.shipmentId && a.sequenceNumber === b.sequenceNumber &&
  a.transactionId === b.transactionId && a.fromHub === b.fromHub && a.toHub === b.toHub &&
  a.eventKind === b.eventKind && a.occurredAt === b.occurredAt && a.signedBy === b.signedBy &&
  a.signature === b.signature && (a.location ?? null) === (b.location ?? null);

type Conn = ErpDb | Parameters<Parameters<ErpDb["transaction"]>[0]>[0];

function storedEvents(db: Conn, shipmentId: string): ShipmentEvent[] {
  return db.select().from(shipmentEvents).where(eq(shipmentEvents.shipmentId, shipmentId))
    .orderBy(asc(shipmentEvents.sequenceNumber)).all().map(toEvent);
}

function insertEvent(db: Conn, e: ShipmentEvent, at: string): void {
  db.insert(shipmentEvents).values({
    id: e.id, shipmentId: e.shipmentId, sequenceNumber: e.sequenceNumber, transactionId: e.transactionId,
    fromHub: e.fromHub, toHub: e.toHub, eventKind: e.eventKind, location: e.location ?? null,
    signedBy: e.signedBy, signature: e.signature, occurredAt: e.occurredAt, createdAt: at,
  }).run();
}

/** Hubs allowed to extend a chain: the dispatcher plus every named next custodian. */
function authorisedReporters(chain: readonly ShipmentEvent[]): Set<string> {
  const set = new Set<string>();
  if (chain[0]) set.add(chain[0].fromHub);
  for (const e of chain) set.add(e.toHub);
  return set;
}

const partiesOf = (events: readonly ShipmentEvent[]): Set<string> =>
  new Set(events.flatMap((e) => [e.fromHub, e.toHub]));

// â”€â”€ B2B messages â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

type MessageCtx = { fromHubDid: string; toHubDid: string; vertical: B2BTransaction["vertical"]; now: Date };

const base = (ctx: MessageCtx, transactionId: string) => ({
  "@context": "https://sApps.io/vocab/v1" as const,
  type: "B2BTransaction" as const,
  transactionId,
  fromHub: ctx.fromHubDid,
  toHub: ctx.toHubDid,
  vertical: ctx.vertical,
  module: "SupplyChain" as const,
  signedBy: `${ctx.fromHubDid}#${ctx.fromHubDid.slice("did:key:".length)}`,
  timestamp: ctx.now.toISOString(),
});

/** One signed event. The B2B transaction id is the event's own transaction id. */
export function buildShipmentEventMessage(event: ShipmentEvent, ctx: MessageCtx): B2BTransaction {
  return { ...base(ctx, event.transactionId), payload: { kind: "ShipmentEvent", event } };
}

/** The whole chain so far, for a Hub that has just been named as the next custodian. */
export function buildShipmentHistoryMessage(
  shipmentId: string,
  events: readonly ShipmentEvent[],
  ctx: MessageCtx & { transactionId: string }
): B2BTransaction {
  return { ...base(ctx, ctx.transactionId), payload: { kind: "ShipmentHistory", shipmentId, events: [...events] } };
}

// â”€â”€ Local events: dispatchShipment, reportShipmentEvent â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export type LocalDeps = {
  bus: B2BCommandBus;
  /** This Hub. */
  myDid: string;
  vertical: B2BTransaction["vertical"];
  sign: CustodySigner;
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

  const { event, chain, previousParties } = db.transaction((tx) => {
    const chain = storedEvents(tx, shipmentId);
    const first = kind === "dispatched";
    if (first && chain.length > 0) throw new ShipmentStateError(`shipment ${shipmentId} is already dispatched`);
    if (!first && chain.length === 0) throw new ShipmentStateError(`shipment ${shipmentId} has not been dispatched`);
    if (!first && !authorisedReporters(chain).has(deps.myDid)) {
      throw new ShipmentStateError("this Hub is not in the custody chain of the shipment");
    }

    const unsigned = {
      id: deps.newId(), shipmentId, sequenceNumber: chain.length + 1, transactionId: deps.newId(),
      fromHub: deps.myDid, toHub: params.toHub, eventKind: kind, signedBy: keyRef,
      occurredAt: params.occurredAt ?? now.toISOString(),
      ...(params.location !== undefined ? { location: params.location } : {}),
    };
    const event = ShipmentEventSchema.parse({
      ...unsigned,
      signature: deps.sign(custodyEventSigningInput(unsigned as Omit<ShipmentEvent, "signature">)),
    });
    insertEvent(tx, event, now.toISOString());
    return { event, chain: [...chain, event], previousParties: partiesOf(chain) };
  });

  // The event is stored. Tell every other Hub in the chain; a Hub named for the first time
  // also gets the earlier events, each still carrying its original reporter's signature.
  const recipients = [...partiesOf(chain)].filter((p) => p !== deps.myDid).sort();
  for (const to of recipients) {
    const ctx = { fromHubDid: deps.myDid, toHubDid: to, vertical: deps.vertical, now };
    const message = previousParties.has(to) || chain.length === 1
      ? buildShipmentEventMessage(event, ctx)
      : buildShipmentHistoryMessage(shipmentId, chain, { ...ctx, transactionId: deps.newId() });
    deps.bus.emit("B2BSendRequested", { toHubDID: to, message });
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

// â”€â”€ receiveShipmentEvent â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export type ReceiveResult = {
  outcome: "appended" | "queued" | "duplicate";
  /** Sequence numbers moved from the pending queue into the chain by this message. */
  resolved: number[];
  /** Queued events dropped because their reporter was not allowed to extend the chain. */
  rejected: number[];
  latestSeq: number;
};

export type ReceiveCtx = {
  /** This Hub. */
  myDid: string;
  verify: CustodyVerifier;
  now?: Date;
  events?: CustodyEventEmitter;
  limits?: Partial<CustodyLimits>;
};

const SinglePayload = z.object({ kind: z.literal("ShipmentEvent"), event: z.unknown() });
export const HistoryPayload = z.object({ kind: z.literal("ShipmentHistory"), shipmentId: z.string().uuid(), events: z.array(z.unknown()) });

function parseEvent(raw: unknown, verify: CustodyVerifier): ShipmentEvent {
  const parsed = ShipmentEventSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidCustodyEvent(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  const e = parsed.data;
  if (signerDidOf(e) !== e.fromHub) throw new InvalidCustodyEvent(["signedBy does not name event.fromHub"]);
  const { signature, ...unsigned } = e;
  if (!verify(e.fromHub, custodyEventSigningInput(unsigned), signature)) {
    throw new InvalidCustodyEvent([`signature does not verify for ${e.fromHub}`]);
  }
  return e;
}

/**
 * Apply one `ShipmentEvent` or `ShipmentHistory` payload. `senderDid` is the Hub that
 * delivered it; it is not trusted to vouch for the content, the signatures are.
 * All-or-nothing: if any event is invalid, or the shipment does not involve this Hub,
 * nothing is stored.
 */
export function receiveShipmentEvent(db: ErpDb, senderDid: string, payload: unknown, ctx: ReceiveCtx): ReceiveResult {
  void senderDid;
  const limits = { ...DEFAULT_LIMITS, ...ctx.limits };
  const now = (ctx.now ?? new Date()).toISOString();

  let events: ShipmentEvent[];
  const single = SinglePayload.safeParse(payload);
  if (single.success) {
    events = [parseEvent(single.data.event, ctx.verify)];
  } else {
    const history = HistoryPayload.safeParse(payload);
    if (!history.success) throw new InvalidCustodyEvent(["payload is not a ShipmentEvent or ShipmentHistory"]);
    if (history.data.events.length === 0) throw new InvalidCustodyEvent(["history is empty"]);
    if (history.data.events.length > limits.maxHistoryEvents) throw new InvalidCustodyEvent(["history is too long"]);
    events = history.data.events.map((raw) => parseEvent(raw, ctx.verify)).sort((a, b) => a.sequenceNumber - b.sequenceNumber);
    if (events.some((e) => e.shipmentId !== history.data.shipmentId)) {
      throw new InvalidCustodyEvent(["history contains an event for a different shipment"]);
    }
  }

  const results = db.transaction((tx) => {
    const out = events.map((e) => applyOne(tx, e, limits, now));
    for (const shipmentId of new Set(events.map((e) => e.shipmentId))) {
      const chain = storedEvents(tx, shipmentId);
      if (chain.length > 0 && !partiesOf(chain).has(ctx.myDid)) {
        throw new InvalidCustodyEvent(["shipment does not involve this Hub"]);
      }
    }
    return out;
  });

  const last = results[results.length - 1]!;
  const outcome: ReceiveResult["outcome"] = results.some((r) => r.outcome === "appended")
    ? "appended"
    : results.some((r) => r.outcome === "queued") ? "queued" : "duplicate";
  const merged: ReceiveResult = {
    outcome,
    resolved: results.flatMap((r) => r.resolved),
    rejected: results.flatMap((r) => r.rejected),
    latestSeq: last.latestSeq,
  };

  const shipmentId = events[0]!.shipmentId;
  if (outcome === "queued") {
    for (const e of events.filter((_, i) => results[i]!.outcome === "queued")) {
      ctx.events?.emit("CustodyEventPending", { shipmentId, sequenceNumber: e.sequenceNumber });
    }
  }
  if (outcome === "appended") ctx.events?.emit("CustodyChainUpdated", { shipmentId, latestSeq: merged.latestSeq });
  return merged;
}

/** Store, queue, or ignore one verified event. */
function applyOne(tx: Conn, e: ShipmentEvent, limits: CustodyLimits, now: string): ReceiveResult {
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
    if (last > 0 && !authorisedReporters(chain).has(e.fromHub)) {
      throw new InvalidCustodyEvent(["reporter is not in the custody chain"]);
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
  const n = (where: ReturnType<typeof eq> | undefined) =>
    tx.select({ n: count() }).from(pendingCustodyEvents).where(where).get()!.n;
  if (n(eq(pendingCustodyEvents.shipmentId, e.shipmentId)) >= limits.maxPendingPerShipment) throw new PendingQueueFull("shipment");
  if (n(eq(pendingCustodyEvents.fromHub, e.fromHub)) >= limits.maxPendingPerReporter) throw new PendingQueueFull("reporter");
  if (n(undefined) >= limits.maxPendingTotal) throw new PendingQueueFull("total");

  tx.insert(pendingCustodyEvents).values({
    id: e.id, shipmentId: e.shipmentId, sequenceNumber: e.sequenceNumber, transactionId: e.transactionId,
    fromHub: e.fromHub, toHub: e.toHub, eventKind: e.eventKind, location: e.location ?? null,
    signedBy: e.signedBy, signature: e.signature, occurredAt: e.occurredAt, queuedAt: now,
  }).run();
  return { outcome: "queued", resolved: [], rejected: [], latestSeq: last };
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

// â”€â”€ queryCustodyChain â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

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

/**
 * What happened to a shipment and when, and nothing else: no Hub DIDs, locations, key
 * references or signatures. Safe to hand to a customer-facing view. It does NOT check who is
 * asking; the caller must already have established that the shipment belongs to them.
 */
export function custodyStatusTimeline(
  db: Conn,
  shipmentId: string
): Array<{ eventKind: ShipmentEventKind; occurredAt: string }> {
  return db.select({ eventKind: shipmentEvents.eventKind, occurredAt: shipmentEvents.occurredAt })
    .from(shipmentEvents).where(eq(shipmentEvents.shipmentId, shipmentId))
    .orderBy(asc(shipmentEvents.sequenceNumber)).all() as Array<{ eventKind: ShipmentEventKind; occurredAt: string }>;
}

export function latestSequence(db: ErpDb, shipmentId: string): number {
  return db.select({ m: max(shipmentEvents.sequenceNumber) }).from(shipmentEvents)
    .where(eq(shipmentEvents.shipmentId, shipmentId)).get()?.m ?? 0;
}

// â”€â”€ Router handler â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/** Handler for module `SupplyChain`, for startB2BRouter. */
export function createSupplyChainHandler(db: ErpDb, ctx: Omit<ReceiveCtx, "now"> & { now?: () => Date }): B2BModuleHandler {
  return (message: InboundB2BMessage) => {
    const kind = (message.payload as { kind?: unknown } | null)?.kind;
    if (kind !== "ShipmentEvent" && kind !== "ShipmentHistory") {
      throw new InvalidCustodyEvent([`unknown SupplyChain message kind '${String(kind)}'`]);
    }
    receiveShipmentEvent(db, message.fromHub, message.payload, { ...ctx, now: ctx.now?.() });
  };
}
