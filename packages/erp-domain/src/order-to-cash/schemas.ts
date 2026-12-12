/**
 * Order-to-Cash zod schemas — TASK-ERP-040.
 * Field names mirror the drizzle tables in src/db/schema.ts.
 *
 * Money is integer minor units (cents). `monthlyRentZAR` keeps the name the spec
 * requires, and is ALSO in minor units (cents of rand), like every other amount.
 *
 * These are the seller's fulfilment records. The cross-Hub negotiation lifecycle
 * (open -> accepted -> ... -> complete) is a separate machine in fsm.ts / the
 * `orders` table.
 */

import { z } from "zod";
import { lineTotalMinor } from "../procure-to-pay/schemas.js";

const id = z.string().uuid();
const iso = z.string().datetime();
const did = z.string().startsWith("did:").min(9);
const text = z.string().min(1);
const qty = z.number().finite().positive();
const minor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const currency = z.string().regex(/^[A-Z]{3}$/);

export const SALES_ORDER_STATUSES = ["draft", "confirmed", "dispatched", "invoiced", "paid", "cancelled"] as const;
export const INVOICE_STATUSES = ["issued", "paid", "void"] as const;
export const AMENDMENT_FIELDS = ["price", "quantity"] as const;
export const CHANNEL_KINDS = ["web", "marketplace", "pos", "edi", "b2b"] as const;

// ── Sales order ──────────────────────────────────────────────────────────────

export const SalesOrderLineSchema = z
  .object({
    id,
    sku: text,
    description: text,
    quantity: qty,
    unitPriceMinor: minor, // fixed at order creation
    lineTotalMinor: minor,
  })
  .refine((l) => l.lineTotalMinor === lineTotalMinor(l.quantity, l.unitPriceMinor), {
    message: "lineTotalMinor must equal round(quantity x unitPriceMinor)",
    path: ["lineTotalMinor"],
  });
export type SalesOrderLine = z.infer<typeof SalesOrderLineSchema>;

const OrderShape = z.object({
  id,
  hubId: text, // selling Hub
  customerRef: text.max(200), // the customer's identifier in this Hub
  customerDid: did.optional(), // set when the customer is another Hub
  channel: text.max(100).optional(), // sales channel id, set with externalRef
  channelKind: z.enum(CHANNEL_KINDS).optional(),
  externalRef: text.max(200).optional(), // the channel's own order reference
  status: z.enum(SALES_ORDER_STATUSES),
  currency,
  totalMinor: minor,
  lines: z.array(SalesOrderLineSchema).min(1),
  createdAt: iso,
  updatedAt: iso,
});

function orderRules(o: z.infer<typeof OrderShape>, ctx: z.RefinementCtx): void {
  if (new Set(o.lines.map((l) => l.id)).size !== o.lines.length) {
    ctx.addIssue({ code: "custom", path: ["lines"], message: "line ids must be unique" });
  }
  if (o.totalMinor !== o.lines.reduce((s, l) => s + l.lineTotalMinor, 0)) {
    ctx.addIssue({ code: "custom", path: ["totalMinor"], message: "totalMinor must equal the sum of line totals" });
  }
  if ((o.channel === undefined) !== (o.externalRef === undefined)) {
    ctx.addIssue({ code: "custom", path: ["externalRef"], message: "channel and externalRef are set together" });
  }
  if (o.channelKind !== undefined && o.channel === undefined) {
    ctx.addIssue({ code: "custom", path: ["channelKind"], message: "channelKind needs a channel" });
  }
  if (Date.parse(o.updatedAt) < Date.parse(o.createdAt)) {
    ctx.addIssue({ code: "custom", path: ["updatedAt"], message: "updatedAt cannot be before createdAt" });
  }
}

export const SalesOrderSchema = OrderShape.extend({ variant: z.literal("Standard") }).superRefine(orderRules);
export type SalesOrder = z.infer<typeof SalesOrderSchema>;

// ── Lease (Real Estate) ──────────────────────────────────────────────────────

/** A sales order labelled as a lease. Requires start date, end date and monthly rent. */
export const LeaseSchema = OrderShape.extend({
  variant: z.literal("Lease"),
  leaseStartDate: z.string().date(),
  leaseEndDate: z.string().date(),
  monthlyRentZAR: minor, // minor units (cents of rand)
}).superRefine((l, ctx) => {
  orderRules(l, ctx);
  if (l.leaseEndDate <= l.leaseStartDate) {
    ctx.addIssue({ code: "custom", path: ["leaseEndDate"], message: "leaseEndDate must be after leaseStartDate" });
  }
  if (l.currency !== "ZAR") {
    ctx.addIssue({ code: "custom", path: ["currency"], message: "a lease is priced in ZAR" });
  }
});
export type Lease = z.infer<typeof LeaseSchema>;

/** Either kind of order, chosen by `variant`. */
export const AnySalesOrderSchema = z.union([SalesOrderSchema, LeaseSchema]);
export type AnySalesOrder = SalesOrder | Lease;

// ── Dispatch ─────────────────────────────────────────────────────────────────

export const DispatchLineSchema = z.object({
  id,
  orderLineId: id,
  quantity: qty,
  lotId: id.optional(),
});
export type DispatchLine = z.infer<typeof DispatchLineSchema>;

export const DispatchRecordSchema = z
  .object({
    id,
    orderId: id,
    dispatchedBy: did, // actor DID
    dispatchedAt: iso,
    shipmentId: id.optional(), // supply-chain shipment, when one was created
    lines: z.array(DispatchLineSchema).min(1),
  })
  .refine((d) => new Set(d.lines.map((l) => l.orderLineId)).size === d.lines.length, {
    message: "a dispatch may cover each order line only once",
    path: ["lines"],
  });
export type DispatchRecord = z.infer<typeof DispatchRecordSchema>;

// ── Customer invoice ─────────────────────────────────────────────────────────

export const CustomerInvoiceLineSchema = z
  .object({
    id,
    orderLineId: id,
    quantity: qty,
    unitPriceMinor: minor,
    lineTotalMinor: minor,
  })
  .refine((l) => l.lineTotalMinor === lineTotalMinor(l.quantity, l.unitPriceMinor), {
    message: "lineTotalMinor must equal round(quantity x unitPriceMinor)",
    path: ["lineTotalMinor"],
  });
export type CustomerInvoiceLine = z.infer<typeof CustomerInvoiceLineSchema>;

export const CustomerInvoiceSchema = z
  .object({
    id,
    orderId: id,
    invoiceNumber: text.max(100),
    currency,
    status: z.enum(INVOICE_STATUSES),
    totalMinor: minor,
    issuedAt: iso,
    dueAt: iso.optional(),
    lines: z.array(CustomerInvoiceLineSchema).min(1),
  })
  .superRefine((inv, ctx) => {
    if (new Set(inv.lines.map((l) => l.id)).size !== inv.lines.length) {
      ctx.addIssue({ code: "custom", path: ["lines"], message: "line ids must be unique" });
    }
    if (new Set(inv.lines.map((l) => l.orderLineId)).size !== inv.lines.length) {
      ctx.addIssue({ code: "custom", path: ["lines"], message: "an invoice may bill each order line only once" });
    }
    if (inv.totalMinor !== inv.lines.reduce((s, l) => s + l.lineTotalMinor, 0)) {
      ctx.addIssue({ code: "custom", path: ["totalMinor"], message: "totalMinor must equal the sum of line totals" });
    }
    if (inv.dueAt !== undefined && Date.parse(inv.dueAt) < Date.parse(inv.issuedAt)) {
      ctx.addIssue({ code: "custom", path: ["dueAt"], message: "dueAt cannot be before issuedAt" });
    }
  });
export type CustomerInvoice = z.infer<typeof CustomerInvoiceSchema>;

// ── Invoice amendment (audit record) ─────────────────────────────────────────

/** A manual change to an invoice line's price or quantity. Append-only; never edited. */
export const InvoiceAmendmentSchema = z
  .object({
    id,
    invoiceId: id,
    invoiceLineId: id,
    field: z.enum(AMENDMENT_FIELDS),
    oldValue: z.number().finite(),
    newValue: z.number().finite(),
    reason: z.string().trim().min(1).max(500),
    amendedBy: did,
    amendedAt: iso,
  })
  .superRefine((a, ctx) => {
    if (a.oldValue === a.newValue) {
      ctx.addIssue({ code: "custom", path: ["newValue"], message: "an amendment must change the value" });
    }
    for (const key of ["oldValue", "newValue"] as const) {
      const v = a[key];
      if (a.field === "price" && !(Number.isInteger(v) && v >= 0)) {
        ctx.addIssue({ code: "custom", path: [key], message: "a price is a whole number of minor units, 0 or more" });
      }
      if (a.field === "quantity" && !(v > 0)) {
        ctx.addIssue({ code: "custom", path: [key], message: "a quantity must be greater than 0" });
      }
    }
  });
export type InvoiceAmendment = z.infer<typeof InvoiceAmendmentSchema>;
