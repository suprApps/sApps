/**
 * Read-only supply-chain views for the Hub's own UI (TASK-UI-024): the shipment list and one
 * shipment's chain of custody as a timeline.
 *
 * The timeline is the stored chain (events 1..n, in order) followed by what is still waiting: each run
 * of missing sequence numbers becomes one gap step ("waiting for event #N"), and each event that
 * arrived early is shown at its own number, marked as not yet in the chain. A run of missing numbers
 * is one step, so a far-ahead sequence number cannot make the timeline huge.
 *
 * Hub DIDs are public metadata and are returned; `nameOf` may turn one into a name (the Hub's own
 * name, say). Never returned: signatures, key references, transaction ids. Lists are capped.
 *
 * Sync state: a shipment with early events waiting for a missing one is `pending`; otherwise `synced`.
 */
import { and, asc, count, eq, inArray, max } from "drizzle-orm";
import { z } from "zod";
import type { ErpDb } from "../db/client.js";
import { pendingCustodyEvents, shipmentEvents } from "../db/schema.js";
import { SHIPMENT_EVENT_KINDS } from "./schemas.js";

type Kind = (typeof SHIPMENT_EVENT_KINDS)[number];

export const ShipmentSummarySchema = z.strictObject({
  shipmentId: z.uuid(),
  eventCount: z.number().int(),
  pendingCount: z.number().int(),
  latestKind: z.enum(SHIPMENT_EVENT_KINDS).nullable(),
  latestAt: z.string().nullable(),
  dispatchedAt: z.string().nullable(),
  /** The first missing sequence number, when early events are waiting for it. */
  waitingFor: z.number().int().nullable(),
  sync: z.enum(["synced", "pending"]),
});
export type ShipmentSummary = z.infer<typeof ShipmentSummarySchema>;

export type HubRef = { did: string; name: string | null };

export type TimelineStep =
  | { kind: "event"; sequenceNumber: number; eventKind: Kind; reportedBy: HubRef; goingTo: HubRef; location: string | null; occurredAt: string; inChain: boolean }
  | { kind: "gap"; from: number; to: number };

export type CustodyTimeline = {
  shipmentId: string;
  steps: TimelineStep[];
  eventCount: number;
  pendingCount: number;
  sync: "synced" | "pending";
};

export const ShipmentListFilterSchema = z.strictObject({ limit: z.number().int().min(1).max(500).default(100) });

/** Pure: steps for a chain (in order, 1..n) plus queued early events (any order). */
export function buildTimeline<E extends { sequenceNumber: number }>(chain: readonly E[], queued: readonly E[]): Array<{ event: E; inChain: boolean } | { from: number; to: number }> {
  const out: Array<{ event: E; inChain: boolean } | { from: number; to: number }> = chain.map((event) => ({ event, inChain: true }));
  let next = chain.length + 1;
  for (const event of [...queued].sort((a, b) => a.sequenceNumber - b.sequenceNumber)) {
    if (event.sequenceNumber < next) continue; // already covered (should not happen)
    if (event.sequenceNumber > next) out.push({ from: next, to: event.sequenceNumber - 1 });
    out.push({ event, inChain: false });
    next = event.sequenceNumber + 1;
  }
  return out;
}

/** Shipments this Hub is party to, latest activity first. */
export function listShipments(db: ErpDb, filter: z.input<typeof ShipmentListFilterSchema> = {}): ShipmentSummary[] {
  const f = ShipmentListFilterSchema.parse(filter);
  // Shipments with stored or waiting events, by their latest activity (parameterised; no user text in SQL).
  const rows = db.$client.prepare(
    `SELECT shipment_id AS id, max(at) AS last FROM (
       SELECT shipment_id, occurred_at AS at FROM shipment_events
       UNION ALL SELECT shipment_id, queued_at AS at FROM pending_custody_events
     ) GROUP BY shipment_id ORDER BY last DESC, shipment_id LIMIT ?`,
  ).all(f.limit) as { id: string; last: string }[];
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);

  const stats = new Map(db.select({ id: shipmentEvents.shipmentId, n: count(), last: max(shipmentEvents.sequenceNumber) })
    .from(shipmentEvents).where(inArray(shipmentEvents.shipmentId, ids)).groupBy(shipmentEvents.shipmentId).all().map((r) => [r.id, r]));
  const pending = new Map(db.select({ id: pendingCustodyEvents.shipmentId, n: count() })
    .from(pendingCustodyEvents).where(inArray(pendingCustodyEvents.shipmentId, ids)).groupBy(pendingCustodyEvents.shipmentId).all().map((r) => [r.id, r]));
  const at = (id: string, seq: number) =>
    db.select().from(shipmentEvents).where(and(eq(shipmentEvents.shipmentId, id), eq(shipmentEvents.sequenceNumber, seq))).get();

  return rows.map(({ id }) => {
    const s = stats.get(id);
    const p = pending.get(id);
    const eventCount = s?.n ?? 0;
    const latest = s?.last != null ? at(id, s.last) : undefined;
    const first = eventCount > 0 ? at(id, 1) : undefined;
    return ShipmentSummarySchema.parse({
      shipmentId: id, eventCount, pendingCount: p?.n ?? 0,
      latestKind: latest?.eventKind ?? null, latestAt: latest?.occurredAt ?? null, dispatchedAt: first?.occurredAt ?? null,
      waitingFor: p ? eventCount + 1 : null,
      sync: p ? "pending" : "synced",
    });
  });
}

/** One shipment's timeline, or null when this Hub has no record of it. */
export function getCustodyTimeline(db: ErpDb, shipmentId: string, opts: { nameOf?: (did: string) => string | null } = {}): CustodyTimeline | null {
  if (!z.uuid().safeParse(shipmentId).success) return null;
  const chain = db.select().from(shipmentEvents).where(eq(shipmentEvents.shipmentId, shipmentId)).orderBy(asc(shipmentEvents.sequenceNumber)).all();
  const queued = db.select().from(pendingCustodyEvents).where(eq(pendingCustodyEvents.shipmentId, shipmentId))
    .orderBy(asc(pendingCustodyEvents.sequenceNumber)).limit(1_000).all();
  if (chain.length === 0 && queued.length === 0) return null;

  const ref = (did: string): HubRef => ({ did, name: opts.nameOf?.(did) ?? null });
  type Row = { sequenceNumber: number; eventKind: string; fromHub: string; toHub: string; location: string | null; occurredAt: string };
  const steps: TimelineStep[] = buildTimeline<Row>(chain, queued).map((s) =>
    "event" in s
      ? {
        kind: "event", sequenceNumber: s.event.sequenceNumber, eventKind: s.event.eventKind as Kind,
        reportedBy: ref(s.event.fromHub), goingTo: ref(s.event.toHub), location: s.event.location, occurredAt: s.event.occurredAt, inChain: s.inChain,
      }
      : { kind: "gap", from: s.from, to: s.to });
  return { shipmentId, steps, eventCount: chain.length, pendingCount: queued.length, sync: queued.length > 0 ? "pending" : "synced" };
}
