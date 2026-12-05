/**
 * Telling the supplier about a disputed invoice line.
 *
 *   buyer  --InvoiceDispute-->  supplier   (stored in inbound_invoice_disputes)
 *
 * When a person on the buyer's Hub keeps its own figures (disputeMatchException), the buyer sends
 * one InvoiceDispute per exception: which PO, which invoice, which line, and the three figures
 * (ordered, received, invoiced). It carries nothing else from the buyer's books.
 *
 * Trust model, as for PurchaseOrder (inbound.ts): the bus delivers only messages whose schema and
 * signature the P2P layer verified, so `fromHub` is the authenticated buyer. The payload is still
 * untrusted and is checked again. A supplier stores a dispute only for a PO that this buyer sent it.
 * Storing is idempotent by (buyer, disputeId); the same id with other content is refused.
 */
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { B2BTransaction } from "@sapps/shared-schemas";
import type { ErpDb } from "../db/client.js";
import { inboundInvoiceDisputes, inboundPurchaseOrders, matchExceptions, purchaseOrderLines, purchaseOrders, supplierInvoices } from "../db/schema.js";
import type { B2BCommandBus } from "./service.js";

export const InvoiceDisputeSchema = z.strictObject({
  kind: z.literal("InvoiceDispute"),
  disputeId: z.uuid(),
  poId: z.uuid(),
  invoiceNumber: z.string().min(1).max(100),
  sku: z.string().min(1).max(100),
  field: z.enum(["quantity", "price"]),
  poValue: z.number().finite(),
  grnValue: z.number().finite(),
  invoiceValue: z.number().finite(),
  disputedAt: z.iso.datetime(),
});
export type InvoiceDispute = z.infer<typeof InvoiceDisputeSchema>;

export class InvalidInvoiceDispute extends Error {
  constructor(public readonly reasons: string[]) {
    super(`InvalidInvoiceDispute: ${reasons.join("; ")}`);
    this.name = "InvalidInvoiceDispute";
  }
}

export class ConflictingInvoiceDispute extends Error {
  constructor(public readonly buyerDid: string, public readonly disputeId: string) {
    super(`ConflictingInvoiceDispute: ${disputeId} from ${buyerDid} differs from the stored copy`);
    this.name = "ConflictingInvoiceDispute";
  }
}

// ── Buyer side ───────────────────────────────────────────────────────────────

/** The dispute payload for one disputed exception, and the supplier to send it to. Null if not disputed. */
export function disputePayloadFor(db: ErpDb, exceptionId: string): { supplierDid: string; payload: InvoiceDispute } | null {
  const row = db.select({
    id: matchExceptions.id, status: matchExceptions.status, resolvedAt: matchExceptions.resolvedAt, field: matchExceptions.field,
    poValue: matchExceptions.poValue, grnValue: matchExceptions.grnValue, invoiceValue: matchExceptions.invoiceValue,
    poId: matchExceptions.poId, supplierDid: purchaseOrders.supplierDid, invoiceNumber: supplierInvoices.invoiceNumber, sku: purchaseOrderLines.sku,
  }).from(matchExceptions)
    .innerJoin(purchaseOrders, eq(purchaseOrders.id, matchExceptions.poId))
    .innerJoin(supplierInvoices, eq(supplierInvoices.id, matchExceptions.invoiceId))
    .innerJoin(purchaseOrderLines, eq(purchaseOrderLines.id, matchExceptions.poLineId))
    .where(eq(matchExceptions.id, exceptionId)).get();
  if (!row || row.status !== "disputed" || !row.resolvedAt) return null;
  return {
    supplierDid: row.supplierDid,
    payload: InvoiceDisputeSchema.parse({
      kind: "InvoiceDispute", disputeId: row.id, poId: row.poId, invoiceNumber: row.invoiceNumber, sku: row.sku,
      field: row.field, poValue: row.poValue, grnValue: row.grnValue, invoiceValue: row.invoiceValue, disputedAt: row.resolvedAt,
    }),
  };
}

export type DisputeSendDeps = { bus: B2BCommandBus; fromHubDid: string; vertical: B2BTransaction["vertical"]; newId: () => string; now?: Date };

/** Ask the P2P layer to deliver the dispute (queued while the supplier is offline). Returns the message, or null. */
export function sendInvoiceDispute(db: ErpDb, exceptionId: string, deps: DisputeSendDeps): B2BTransaction | null {
  const found = disputePayloadFor(db, exceptionId);
  if (!found) return null;
  const message: B2BTransaction = {
    "@context": "https://sApps.io/vocab/v1",
    type: "B2BTransaction",
    transactionId: deps.newId(),
    fromHub: deps.fromHubDid,
    toHub: found.supplierDid,
    vertical: deps.vertical,
    module: "P2P",
    payload: found.payload,
    signedBy: `${deps.fromHubDid}#${deps.fromHubDid.slice("did:key:".length)}`,
    timestamp: (deps.now ?? new Date()).toISOString(),
  };
  deps.bus.emit("B2BSendRequested", { toHubDID: found.supplierDid, message });
  return message;
}

// ── Supplier side ────────────────────────────────────────────────────────────

const sameDispute = (row: typeof inboundInvoiceDisputes.$inferSelect, d: InvoiceDispute) =>
  row.poId === d.poId && row.invoiceNumber === d.invoiceNumber && row.sku === d.sku && row.field === d.field &&
  row.poValue === d.poValue && row.grnValue === d.grnValue && row.invoiceValue === d.invoiceValue && row.disputedAt === d.disputedAt;

/**
 * Store a dispute from `buyerDid`. `{ duplicate: true }` for an identical re-send. Throws
 * InvalidInvoiceDispute (malformed, from itself, or for a PO this buyer never sent here) or
 * ConflictingInvoiceDispute (same id, other content). Nothing is stored on failure.
 */
export function receiveInvoiceDispute(
  db: ErpDb,
  buyerDid: string,
  payload: unknown,
  ctx: { myDid: string; now?: Date },
): { dispute: InvoiceDispute; duplicate: boolean } {
  const parsed = InvoiceDisputeSchema.safeParse(payload);
  if (!parsed.success) throw new InvalidInvoiceDispute(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  const d = parsed.data;
  if (buyerDid === ctx.myDid) throw new InvalidInvoiceDispute(["a Hub cannot dispute its own invoice"]);

  return db.transaction((tx) => {
    const po = tx.select({ poId: inboundPurchaseOrders.poId }).from(inboundPurchaseOrders)
      .where(and(eq(inboundPurchaseOrders.buyerDid, buyerDid), eq(inboundPurchaseOrders.poId, d.poId))).get();
    if (!po) throw new InvalidInvoiceDispute(["no PO with this id came from this buyer"]);

    const existing = tx.select().from(inboundInvoiceDisputes)
      .where(and(eq(inboundInvoiceDisputes.buyerDid, buyerDid), eq(inboundInvoiceDisputes.disputeId, d.disputeId))).get();
    if (existing) {
      if (!sameDispute(existing, d)) throw new ConflictingInvoiceDispute(buyerDid, d.disputeId);
      return { dispute: d, duplicate: true };
    }
    tx.insert(inboundInvoiceDisputes).values({
      buyerDid, disputeId: d.disputeId, poId: d.poId, invoiceNumber: d.invoiceNumber, sku: d.sku, field: d.field,
      poValue: d.poValue, grnValue: d.grnValue, invoiceValue: d.invoiceValue, disputedAt: d.disputedAt,
      receivedAt: (ctx.now ?? new Date()).toISOString(),
    }).run();
    return { dispute: d, duplicate: false };
  });
}

export const InboundDisputeViewSchema = z.strictObject({
  disputeId: z.string(),
  buyerDid: z.string(),
  buyerName: z.string().nullable(),
  poId: z.string(),
  /** The PO's currency, from the PO this buyer sent. */
  currency: z.string(),
  invoiceNumber: z.string(),
  sku: z.string(),
  field: z.enum(["quantity", "price"]),
  poValue: z.number(),
  grnValue: z.number(),
  invoiceValue: z.number(),
  disputedAt: z.string(),
  receivedAt: z.string(),
});
export type InboundDisputeView = z.infer<typeof InboundDisputeViewSchema>;

/** Disputes buyers sent this Hub, newest first, capped. */
export function listInboundDisputes(db: ErpDb, opts: { limit?: number; hubNameOf?: (did: string) => string | null } = {}): InboundDisputeView[] {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  return db.select({ d: inboundInvoiceDisputes, currency: inboundPurchaseOrders.currency }).from(inboundInvoiceDisputes)
    .innerJoin(inboundPurchaseOrders, and(eq(inboundPurchaseOrders.buyerDid, inboundInvoiceDisputes.buyerDid), eq(inboundPurchaseOrders.poId, inboundInvoiceDisputes.poId)))
    .orderBy(desc(inboundInvoiceDisputes.receivedAt), desc(inboundInvoiceDisputes.disputeId)).limit(limit).all()
    .map(({ d: r, currency }) => InboundDisputeViewSchema.parse({
      disputeId: r.disputeId, buyerDid: r.buyerDid, buyerName: opts.hubNameOf?.(r.buyerDid) ?? null, poId: r.poId, currency,
      invoiceNumber: r.invoiceNumber, sku: r.sku, field: r.field, poValue: r.poValue, grnValue: r.grnValue,
      invoiceValue: r.invoiceValue, disputedAt: r.disputedAt, receivedAt: r.receivedAt,
    }));
}
