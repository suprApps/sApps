/**
 * Procure-to-Pay zod schemas — TASK-ERP-030.
 * Field names mirror the drizzle tables in src/db/schema.ts. Money is integer
 * minor units (cents). Quantities are finite positive numbers (SQLite REAL).
 *
 * Cross-object rules (a GRN line must reference a line of its PO, three-way
 * matching) belong to the workflow logic in ERP-031, not here.
 */

import { z } from "zod";

const id = z.string().uuid();
const iso = z.string().datetime();
const did = z.string().startsWith("did:").min(9);
const text = z.string().min(1);
const qty = z.number().finite().positive();
const minor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const currency = z.string().regex(/^[A-Z]{3}$/);

export const PO_STATUSES = ["draft", "pending", "acknowledged", "received", "invoiced", "paid", "cancelled"] as const;
export const MATCH_FIELDS = ["quantity", "price"] as const;
/** open: needs a person. resolved: the invoice was accepted. disputed: this Hub keeps its own figures. */
export const MATCH_STATUSES = ["open", "resolved", "disputed"] as const;

/** Line total in minor units: quantity x unit price, rounded to the nearest minor unit. */
export const lineTotalMinor = (quantity: number, unitPriceMinor: number): number =>
  Math.round(quantity * unitPriceMinor);

// ── Purchase order ───────────────────────────────────────────────────────────

export const PurchaseOrderLineSchema = z
  .object({
    id,
    sku: text,
    description: text,
    quantity: qty,
    unitPriceMinor: minor,
    lineTotalMinor: minor,
  })
  .refine((l) => l.lineTotalMinor === lineTotalMinor(l.quantity, l.unitPriceMinor), {
    message: "lineTotalMinor must equal round(quantity x unitPriceMinor)",
    path: ["lineTotalMinor"],
  });
export type PurchaseOrderLine = z.infer<typeof PurchaseOrderLineSchema>;

export const PurchaseOrderSchema = z
  .object({
    id,
    hubId: text, // buying Hub
    supplierDid: did, // selling Hub
    status: z.enum(PO_STATUSES),
    currency,
    totalMinor: minor,
    lines: z.array(PurchaseOrderLineSchema).min(1),
    createdAt: iso,
    updatedAt: iso,
  })
  .superRefine((po, ctx) => {
    if (new Set(po.lines.map((l) => l.id)).size !== po.lines.length) {
      ctx.addIssue({ code: "custom", path: ["lines"], message: "line ids must be unique" });
    }
    if (po.totalMinor !== po.lines.reduce((s, l) => s + l.lineTotalMinor, 0)) {
      ctx.addIssue({ code: "custom", path: ["totalMinor"], message: "totalMinor must equal the sum of line totals" });
    }
    if (Date.parse(po.updatedAt) < Date.parse(po.createdAt)) {
      ctx.addIssue({ code: "custom", path: ["updatedAt"], message: "updatedAt cannot be before createdAt" });
    }
  });
export type PurchaseOrder = z.infer<typeof PurchaseOrderSchema>;

// ── Goods receipt note ───────────────────────────────────────────────────────

export const GrnLineSchema = z.object({
  id,
  poLineId: id,
  received: qty,
  lotId: id.optional(),
});
export type GrnLine = z.infer<typeof GrnLineSchema>;

export const GoodsReceiptNoteSchema = z
  .object({
    id,
    poId: id,
    receivedBy: did, // actor DID
    receivedAt: iso,
    notes: z.string().optional(),
    lines: z.array(GrnLineSchema).min(1),
  })
  .refine((g) => new Set(g.lines.map((l) => l.poLineId)).size === g.lines.length, {
    message: "a GRN may receive each PO line only once",
    path: ["lines"],
  });
export type GoodsReceiptNote = z.infer<typeof GoodsReceiptNoteSchema>;

// ── Supplier invoice ─────────────────────────────────────────────────────────

export const SupplierInvoiceLineSchema = z.object({
  id,
  poLineId: id,
  quantity: qty,
  unitPriceMinor: minor,
});
export type SupplierInvoiceLine = z.infer<typeof SupplierInvoiceLineSchema>;

export const SupplierInvoiceSchema = z
  .object({
    id,
    poId: id,
    supplierDid: did,
    invoiceNumber: text.max(100),
    currency,
    totalMinor: minor,
    issuedAt: iso,
    createdAt: iso,
    lines: z.array(SupplierInvoiceLineSchema).min(1),
  })
  .superRefine((inv, ctx) => {
    if (new Set(inv.lines.map((l) => l.poLineId)).size !== inv.lines.length) {
      ctx.addIssue({ code: "custom", path: ["lines"], message: "an invoice may bill each PO line only once" });
    }
    const sum = inv.lines.reduce((s, l) => s + lineTotalMinor(l.quantity, l.unitPriceMinor), 0);
    if (inv.totalMinor !== sum) {
      ctx.addIssue({ code: "custom", path: ["totalMinor"], message: "totalMinor must equal the sum of line totals" });
    }
  });
export type SupplierInvoice = z.infer<typeof SupplierInvoiceSchema>;

// ── Match exception ──────────────────────────────────────────────────────────

export const MatchExceptionSchema = z
  .object({
    id,
    poId: id,
    grnId: id,
    invoiceId: id,
    poLineId: id,
    field: z.enum(MATCH_FIELDS),
    poValue: z.number().finite(),
    grnValue: z.number().finite(),
    invoiceValue: z.number().finite(),
    status: z.enum(MATCH_STATUSES),
    createdAt: iso,
    resolvedAt: iso.optional(),
  })
  .superRefine((e, ctx) => {
    if (e.status !== "open" && e.resolvedAt === undefined) {
      ctx.addIssue({ code: "custom", path: ["resolvedAt"], message: "a decided (resolved or disputed) exception needs resolvedAt" });
    }
    if (e.status === "open" && e.resolvedAt !== undefined) {
      ctx.addIssue({ code: "custom", path: ["resolvedAt"], message: "an open exception cannot have resolvedAt" });
    }
  });
export type MatchException = z.infer<typeof MatchExceptionSchema>;
