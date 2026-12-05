/**
 * Read-only Order-to-Cash views for the Hub's own UI (TASK-UI-023): the sales order list, one order
 * with its dispatches and invoices, and one invoice with its amendment history.
 *
 * Fixed shapes: no selling Hub id, no actor DIDs (who dispatched), no lot ids. An amendment says WHO
 * made it by name: the caller passes `nameOf`, which turns the stored DID into a roster name (the DID
 * itself never leaves). Prices are the Hub's own data: these views are for the Hub's UI, never for a
 * consumer or an agent projection (publicView.ts is that). Lists are capped (default 100, max 500).
 */
import { and, asc, count, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { ErpDb } from "../db/client.js";
import {
  customerInvoiceLines, customerInvoices, dispatchLines, dispatchRecords, invoiceAmendments, leases, salesOrderLines, salesOrders,
} from "../db/schema.js";
import { AMENDMENT_FIELDS, INVOICE_STATUSES, SALES_ORDER_STATUSES } from "./schemas.js";
import { guestContactFor } from "../menu/index.js";

export const SALES_VARIANTS = ["Standard", "Lease"] as const;

export type LeaseTermsView = { leaseStartDate: string; leaseEndDate: string; monthlyRentZAR: number };

export const SalesOrderSummarySchema = z.strictObject({
  orderId: z.uuid(),
  customerRef: z.string(),
  customerDid: z.string().nullable(),
  variant: z.enum(SALES_VARIANTS),
  status: z.enum(SALES_ORDER_STATUSES),
  currency: z.string(),
  totalMinor: z.number().int(),
  lineCount: z.number().int(),
  lease: z.strictObject({ leaseStartDate: z.string(), leaseEndDate: z.string(), monthlyRentZAR: z.number().int() }).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SalesOrderSummary = z.infer<typeof SalesOrderSummarySchema>;

export type SalesOrderLineView = {
  lineId: string;
  sku: string;
  description: string;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  dispatched: number;
};

export type DispatchView = {
  dispatchId: string;
  dispatchedAt: string;
  shipmentId: string | null;
  lines: { lineId: string; sku: string; quantity: number }[];
};

export type InvoiceSummaryView = {
  invoiceId: string;
  invoiceNumber: string;
  status: (typeof INVOICE_STATUSES)[number];
  totalMinor: number;
  issuedAt: string;
  dueAt: string | null;
  amendmentCount: number;
};

export type SalesOrderDetail = SalesOrderSummary & {
  lines: SalesOrderLineView[];
  dispatches: DispatchView[];
  invoices: InvoiceSummaryView[];
  /** The guest behind an EatOut order (name, phone, note), for the Hub's own users; null otherwise. */
  guest: { reference: string; guestName: string; guestPhone: string; note: string | null } | null;
};

export type AmendmentView = {
  amendmentId: string;
  invoiceLineId: string;
  sku: string;
  field: (typeof AMENDMENT_FIELDS)[number];
  /** price: minor units. quantity: a quantity. */
  oldValue: number;
  newValue: number;
  reason: string;
  /** The roster name of who made the change, or "Unknown user". */
  amendedBy: string;
  amendedAt: string;
};

export type CustomerInvoiceView = InvoiceSummaryView & {
  orderId: string;
  orderVariant: (typeof SALES_VARIANTS)[number];
  customerRef: string;
  currency: string;
  lines: { invoiceLineId: string; sku: string; description: string; quantity: number; unitPriceMinor: number; lineTotalMinor: number }[];
  amendments: AmendmentView[];
};

export const SalesOrderFilterSchema = z.strictObject({
  status: z.enum(SALES_ORDER_STATUSES).optional(),
  variant: z.enum(SALES_VARIANTS).optional(),
  limit: z.number().int().min(1).max(500).default(100),
});
export type SalesOrderFilter = z.input<typeof SalesOrderFilterSchema>;

type OrderRow = typeof salesOrders.$inferSelect;

function summaries(db: ErpDb, rows: OrderRow[]): SalesOrderSummary[] {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const lineCounts = new Map(
    db.select({ orderId: salesOrderLines.orderId, n: count() }).from(salesOrderLines)
      .where(inArray(salesOrderLines.orderId, ids)).groupBy(salesOrderLines.orderId).all().map((r) => [r.orderId, r.n]),
  );
  const terms = new Map(db.select().from(leases).where(inArray(leases.orderId, ids)).all().map((l) => [l.orderId, l]));
  return rows.map((r) => {
    const l = terms.get(r.id);
    return SalesOrderSummarySchema.parse({
      orderId: r.id, customerRef: r.customerRef, customerDid: r.customerDid, variant: r.variant, status: r.status,
      currency: r.currency, totalMinor: r.totalMinor, lineCount: lineCounts.get(r.id) ?? 0,
      lease: l ? { leaseStartDate: l.leaseStartDate, leaseEndDate: l.leaseEndDate, monthlyRentZAR: l.monthlyRentZAR } : null,
      createdAt: r.createdAt, updatedAt: r.updatedAt,
    });
  });
}

/** Sales orders and leases, newest first. */
export function listSalesOrders(db: ErpDb, filter: SalesOrderFilter = {}): SalesOrderSummary[] {
  const f = SalesOrderFilterSchema.parse(filter);
  const where = and(
    f.status ? eq(salesOrders.status, f.status) : undefined,
    f.variant ? eq(salesOrders.variant, f.variant) : undefined,
  );
  const rows = db.select().from(salesOrders).where(where).orderBy(desc(salesOrders.createdAt), asc(salesOrders.id)).limit(f.limit).all();
  return summaries(db, rows);
}

function invoiceSummaries(db: ErpDb, rows: (typeof customerInvoices.$inferSelect)[]): InvoiceSummaryView[] {
  if (rows.length === 0) return [];
  const amended = new Map(
    db.select({ invoiceId: invoiceAmendments.invoiceId, n: count() }).from(invoiceAmendments)
      .where(inArray(invoiceAmendments.invoiceId, rows.map((r) => r.id))).groupBy(invoiceAmendments.invoiceId).all().map((r) => [r.invoiceId, r.n]),
  );
  return rows.map((i) => ({
    invoiceId: i.id, invoiceNumber: i.invoiceNumber, status: i.status as InvoiceSummaryView["status"], totalMinor: i.totalMinor,
    issuedAt: i.issuedAt, dueAt: i.dueAt, amendmentCount: amended.get(i.id) ?? 0,
  }));
}

/** One order with lines (and how much of each has gone), dispatches and invoices, or null. */
export function getSalesOrderView(db: ErpDb, orderId: string): SalesOrderDetail | null {
  if (!z.uuid().safeParse(orderId).success) return null;
  const row = db.select().from(salesOrders).where(eq(salesOrders.id, orderId)).get();
  if (!row) return null;
  const [summary] = summaries(db, [row]);

  const lines = db.select().from(salesOrderLines).where(eq(salesOrderLines.orderId, orderId)).orderBy(asc(salesOrderLines.position)).all();
  const skuOf = new Map(lines.map((l) => [l.id, l.sku]));
  const heads = db.select().from(dispatchRecords).where(eq(dispatchRecords.orderId, orderId)).orderBy(asc(dispatchRecords.dispatchedAt), asc(dispatchRecords.id)).all();
  const sent = heads.length === 0 ? [] : db.select().from(dispatchLines).where(inArray(dispatchLines.dispatchId, heads.map((h) => h.id))).all();
  const invoices = db.select().from(customerInvoices).where(eq(customerInvoices.orderId, orderId)).orderBy(asc(customerInvoices.issuedAt), asc(customerInvoices.id)).all();

  return {
    ...summary!,
    lines: lines.map((l) => ({
      lineId: l.id, sku: l.sku, description: l.description, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor,
      lineTotalMinor: l.lineTotalMinor, dispatched: sent.filter((s) => s.orderLineId === l.id).reduce((s, d) => s + d.quantity, 0),
    })),
    dispatches: heads.map((h) => ({
      dispatchId: h.id, dispatchedAt: h.dispatchedAt, shipmentId: h.shipmentId,
      lines: sent.filter((s) => s.dispatchId === h.id).map((s) => ({ lineId: s.orderLineId, sku: skuOf.get(s.orderLineId) ?? "", quantity: s.quantity })),
    })),
    invoices: invoiceSummaries(db, invoices),
    guest: guestContactFor(db, orderId),
  };
}

/** One customer invoice with its lines and amendment history (oldest first), or null. */
export function getCustomerInvoiceView(
  db: ErpDb,
  invoiceId: string,
  opts: { nameOf?: (did: string) => string | null } = {}
): CustomerInvoiceView | null {
  if (!z.uuid().safeParse(invoiceId).success) return null;
  const inv = db.select().from(customerInvoices).where(eq(customerInvoices.id, invoiceId)).get();
  if (!inv) return null;
  const order = db.select({ variant: salesOrders.variant, customerRef: salesOrders.customerRef }).from(salesOrders).where(eq(salesOrders.id, inv.orderId)).get()!;
  const lines = db.select({
    id: customerInvoiceLines.id, sku: salesOrderLines.sku, description: salesOrderLines.description, quantity: customerInvoiceLines.quantity,
    unitPriceMinor: customerInvoiceLines.unitPriceMinor, lineTotalMinor: customerInvoiceLines.lineTotalMinor,
  }).from(customerInvoiceLines)
    .innerJoin(salesOrderLines, eq(salesOrderLines.id, customerInvoiceLines.orderLineId))
    .where(eq(customerInvoiceLines.invoiceId, invoiceId)).orderBy(asc(customerInvoiceLines.position)).all();
  const skuOf = new Map(lines.map((l) => [l.id, l.sku]));
  const amendments = db.select().from(invoiceAmendments).where(eq(invoiceAmendments.invoiceId, invoiceId))
    .orderBy(asc(invoiceAmendments.amendedAt), asc(invoiceAmendments.id)).all();
  const name = (did: string) => opts.nameOf?.(did) ?? "Unknown user";

  return {
    ...invoiceSummaries(db, [inv])[0]!,
    orderId: inv.orderId,
    orderVariant: order.variant as CustomerInvoiceView["orderVariant"],
    customerRef: order.customerRef,
    currency: inv.currency,
    lines: lines.map((l) => ({ invoiceLineId: l.id, sku: l.sku, description: l.description, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, lineTotalMinor: l.lineTotalMinor })),
    amendments: amendments.map((a) => ({
      amendmentId: a.id, invoiceLineId: a.invoiceLineId, sku: skuOf.get(a.invoiceLineId) ?? "", field: a.field as AmendmentView["field"],
      oldValue: a.oldValue, newValue: a.newValue, reason: a.reason, amendedBy: name(a.amendedBy), amendedAt: a.amendedAt,
    })),
  };
}
