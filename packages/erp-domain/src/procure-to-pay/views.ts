/**
 * Read-only Procure-to-Pay views for the Hub's own UI (TASK-UI-022): the PO list and one PO with its
 * goods receipts, invoices and three-way-match exceptions.
 *
 * Fixed shapes: no buyer Hub id, no actor DIDs (who received the goods), no lot ids. Prices are the
 * Hub's own data: these views are for the Hub's UI, never for a consumer or an agent projection.
 * Lists are capped (default 100, max 500).
 *
 * Sync state of a PO (poSyncState): an open match exception is a `conflict` (the supplier's invoice
 * and this Hub's receipt disagree, and a person must decide); a PO sent and not yet acknowledged by
 * the supplier is `pending`; a draft was never shared (null); anything else is `synced`.
 */
import { and, asc, count, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { ErpDb } from "../db/client.js";
import {
  grnLines, grns, matchExceptions, purchaseOrderLines, purchaseOrders, supplierInvoiceLines, supplierInvoices,
} from "../db/schema.js";
import { MATCH_FIELDS, MATCH_STATUSES, PO_STATUSES } from "./schemas.js";

export const PO_SYNC_STATES = ["synced", "pending", "conflict"] as const;
export const LINE_MATCH_STATES = ["not-invoiced", "matched", "exception", "disputed", "resolved"] as const;

export const PoSummarySchema = z.strictObject({
  poId: z.uuid(),
  supplierDid: z.string(),
  /** The name the supplier Hub signed for itself (self-declared), when this Hub has seen it. */
  supplierName: z.string().nullable(),
  status: z.enum(PO_STATUSES),
  currency: z.string(),
  totalMinor: z.number().int(),
  lineCount: z.number().int(),
  openExceptions: z.number().int(),
  /** Exceptions where this Hub kept its own figures; the PO waits for a corrected invoice. */
  disputedExceptions: z.number().int(),
  sync: z.enum(PO_SYNC_STATES).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PoSummary = z.infer<typeof PoSummarySchema>;

export type PoLineView = {
  lineId: string;
  sku: string;
  description: string;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  received: number;
  /** Total quantity billed on all invoices for this line; null when not invoiced. */
  invoiced: number | null;
  match: (typeof LINE_MATCH_STATES)[number];
};

export type GrnView = {
  grnId: string;
  receivedAt: string;
  notes: string | null;
  lines: { lineId: string; sku: string; received: number }[];
};

export type InvoiceView = { invoiceId: string; invoiceNumber: string; issuedAt: string; totalMinor: number };

export type MatchExceptionView = {
  exceptionId: string;
  lineId: string;
  sku: string;
  invoiceNumber: string;
  field: (typeof MATCH_FIELDS)[number];
  /** quantity: ordered / received / invoiced. price: unit price in minor units (PO, PO, invoice). */
  poValue: number;
  grnValue: number;
  invoiceValue: number;
  status: (typeof MATCH_STATUSES)[number];
  createdAt: string;
  resolvedAt: string | null;
};

export type PoDetail = PoSummary & {
  lines: PoLineView[];
  grns: GrnView[];
  invoices: InvoiceView[];
  exceptions: MatchExceptionView[];
};

export const PoListFilterSchema = z.strictObject({
  status: z.enum(PO_STATUSES).optional(),
  supplier: z.string().startsWith("did:").max(200).optional(),
  limit: z.number().int().min(1).max(500).default(100),
});
export type PoListFilter = z.input<typeof PoListFilterSchema>;

/**
 * Pure: how a PO's sync state reads in the UI. An open exception needs a person (conflict); a
 * disputed one waits for the supplier's corrected invoice (pending).
 */
export function poSyncState(po: { status: string; openExceptions: number; disputedExceptions?: number }): PoSummary["sync"] {
  if (po.openExceptions > 0) return "conflict";
  if ((po.disputedExceptions ?? 0) > 0) return "pending";
  if (po.status === "draft") return null;
  if (po.status === "pending") return "pending";
  return "synced";
}

/** Pure: the three-way-match state of one PO line. Open wins, then disputed, then resolved. */
export function lineMatchState(invoiced: number | null, exceptions: readonly { status: string }[]): PoLineView["match"] {
  if (exceptions.some((e) => e.status === "open")) return "exception";
  if (exceptions.some((e) => e.status === "disputed")) return "disputed";
  if (exceptions.length > 0) return "resolved";
  return invoiced === null ? "not-invoiced" : "matched";
}

type PoRow = typeof purchaseOrders.$inferSelect;

/** Turns a Hub DID into the name it signed for itself, or null. Injected: erp-domain holds no directory. */
export type HubNameOf = (did: string) => string | null;

function summaries(db: ErpDb, rows: PoRow[], hubNameOf?: HubNameOf): PoSummary[] {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const lineCounts = new Map(
    db.select({ poId: purchaseOrderLines.poId, n: count() }).from(purchaseOrderLines)
      .where(inArray(purchaseOrderLines.poId, ids)).groupBy(purchaseOrderLines.poId).all().map((r) => [r.poId, r.n]),
  );
  const byStatus = (status: "open" | "disputed") => new Map(
    db.select({ poId: matchExceptions.poId, n: count() }).from(matchExceptions)
      .where(and(inArray(matchExceptions.poId, ids), eq(matchExceptions.status, status)))
      .groupBy(matchExceptions.poId).all().map((r) => [r.poId, r.n]),
  );
  const open = byStatus("open");
  const disputed = byStatus("disputed");
  return rows.map((r) => {
    const openExceptions = open.get(r.id) ?? 0;
    const disputedExceptions = disputed.get(r.id) ?? 0;
    return PoSummarySchema.parse({
      poId: r.id, supplierDid: r.supplierDid, supplierName: hubNameOf?.(r.supplierDid) ?? null, status: r.status, currency: r.currency, totalMinor: r.totalMinor,
      lineCount: lineCounts.get(r.id) ?? 0, openExceptions, disputedExceptions,
      sync: poSyncState({ status: r.status, openExceptions, disputedExceptions }),
      createdAt: r.createdAt, updatedAt: r.updatedAt,
    });
  });
}

/** Purchase orders, newest first. */
export function listPurchaseOrders(db: ErpDb, filter: PoListFilter = {}, opts: { hubNameOf?: HubNameOf } = {}): PoSummary[] {
  const f = PoListFilterSchema.parse(filter);
  const where = and(
    f.status ? eq(purchaseOrders.status, f.status) : undefined,
    f.supplier ? eq(purchaseOrders.supplierDid, f.supplier) : undefined,
  );
  const rows = db.select().from(purchaseOrders).where(where)
    .orderBy(desc(purchaseOrders.createdAt), asc(purchaseOrders.id)).limit(f.limit).all();
  return summaries(db, rows, opts.hubNameOf);
}

/** One PO with lines, receipts, invoices and match exceptions, or null when it is not in this Hub. */
export function getPurchaseOrderView(db: ErpDb, poId: string, opts: { hubNameOf?: HubNameOf } = {}): PoDetail | null {
  if (!z.uuid().safeParse(poId).success) return null;
  const row = db.select().from(purchaseOrders).where(eq(purchaseOrders.id, poId)).get();
  if (!row) return null;
  const [summary] = summaries(db, [row], opts.hubNameOf);

  const lines = db.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.poId, poId)).orderBy(asc(purchaseOrderLines.sku), asc(purchaseOrderLines.id)).all();
  const skuOf = new Map(lines.map((l) => [l.id, l.sku]));

  const heads = db.select().from(grns).where(eq(grns.poId, poId)).orderBy(asc(grns.receivedAt), asc(grns.id)).all();
  const receipts = heads.length === 0 ? [] : db.select().from(grnLines).where(inArray(grnLines.grnId, heads.map((h) => h.id))).all();

  const invoices = db.select().from(supplierInvoices).where(eq(supplierInvoices.poId, poId)).orderBy(asc(supplierInvoices.issuedAt), asc(supplierInvoices.id)).all();
  const billed = invoices.length === 0 ? [] : db.select().from(supplierInvoiceLines).where(inArray(supplierInvoiceLines.invoiceId, invoices.map((i) => i.id))).all();
  const numberOf = new Map(invoices.map((i) => [i.id, i.invoiceNumber]));

  const exceptions = db.select().from(matchExceptions).where(eq(matchExceptions.poId, poId)).orderBy(asc(matchExceptions.createdAt), asc(matchExceptions.id)).all();

  return {
    ...summary!,
    lines: lines.map((l) => {
      const billedRows = billed.filter((b) => b.poLineId === l.id);
      const invoiced = billedRows.length === 0 ? null : billedRows.reduce((s, b) => s + b.quantity, 0);
      return {
        lineId: l.id, sku: l.sku, description: l.description, quantity: l.quantity,
        unitPriceMinor: l.unitPriceMinor, lineTotalMinor: l.lineTotal,
        received: receipts.filter((r) => r.poLineId === l.id).reduce((s, r) => s + r.received, 0),
        invoiced,
        match: lineMatchState(invoiced, exceptions.filter((e) => e.poLineId === l.id)),
      };
    }),
    grns: heads.map((h) => ({
      grnId: h.id, receivedAt: h.receivedAt, notes: h.notes,
      lines: receipts.filter((r) => r.grnId === h.id).map((r) => ({ lineId: r.poLineId, sku: skuOf.get(r.poLineId) ?? "", received: r.received })),
    })),
    invoices: invoices.map((i) => ({ invoiceId: i.id, invoiceNumber: i.invoiceNumber, issuedAt: i.issuedAt, totalMinor: i.totalMinor })),
    exceptions: exceptions.map((e) => ({
      exceptionId: e.id, lineId: e.poLineId, sku: skuOf.get(e.poLineId) ?? "", invoiceNumber: numberOf.get(e.invoiceId) ?? "",
      field: e.field as MatchExceptionView["field"], poValue: e.poValue, grnValue: e.grnValue, invoiceValue: e.invoiceValue,
      status: e.status as MatchExceptionView["status"], createdAt: e.createdAt, resolvedAt: e.resolvedAt,
    })),
  };
}
