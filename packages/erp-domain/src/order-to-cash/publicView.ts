/**
 * Consumer-facing view of a sales order: what a customer sees of their own order.
 *
 * The view is built by an ALLOWLIST: each field below is copied by name, and the result is
 * checked against a strict schema. A column added to the order later is not shown until it is
 * added here on purpose. The generic private-name filter is then run over the result as a
 * second guard.
 *
 * What the customer sees: what they ordered, what they pay, and where it stands.
 * What they never see: the selling Hub's internal id, the customer reference and DID used for
 * matching, costs and margins, who handled the order, or anything on another customer's order.
 *
 * Money fields use their own names (`unitPrice`, `amount`, `total`; minor units of `currency`)
 * so they are never confused with the cost fields the private-name filter exists to remove.
 * An order in `draft` is the seller's working copy and is not shown.
 *
 * TASK-ERP-060 follow-up
 */

import { z } from "zod";
import { applyConsumerProjection, PRIVATE_ORDER_FIELDS } from "../shared/projection.js";
import { SALES_ORDER_STATUSES, type AnySalesOrder, type CustomerInvoice } from "./schemas.js";

// ── The public shape ─────────────────────────────────────────────────────────

const minor = z.number().int().nonnegative();

export const PublicOrderLineSchema = z.strictObject({
  id: z.string().uuid(),
  sku: z.string(),
  description: z.string(),
  quantity: z.number(),
  unitPrice: minor,
  amount: minor,
});

export const PublicSalesOrderViewSchema = z.strictObject({
  orderId: z.string().uuid(),
  status: z.enum(SALES_ORDER_STATUSES),
  currency: z.string(),
  placedAt: z.string(),
  updatedAt: z.string(),
  lines: z.array(PublicOrderLineSchema),
  total: minor,
  /** Present only for a lease. */
  lease: z.strictObject({ startDate: z.string(), endDate: z.string(), monthlyRent: minor }).optional(),
});
export type PublicSalesOrderView = z.infer<typeof PublicSalesOrderViewSchema>;

/** A row in a customer's order list. */
export const PublicOrderSummarySchema = z.strictObject({
  orderId: z.string().uuid(),
  status: z.enum(SALES_ORDER_STATUSES),
  currency: z.string(),
  placedAt: z.string(),
  total: minor,
  lineCount: z.number().int().nonnegative(),
});
export type PublicOrderSummary = z.infer<typeof PublicOrderSummarySchema>;

// ── Who is asking ────────────────────────────────────────────────────────────

/** The authenticated customer. The caller establishes this; it is never read from the order. */
export type OrderRequester = { customerRef?: string; did?: string };

/**
 * Not found, not yours, and not shown (a draft) all look the same, so a customer cannot find out
 * whether someone else's order id exists.
 */
export class OrderNotVisible extends Error {
  constructor() {
    super("OrderNotVisible: no such order");
    this.name = "OrderNotVisible";
  }
}

export const RequesterSchema = z
  .object({ customerRef: z.string().min(1).optional(), did: z.string().min(1).optional() })
  .refine((r) => r.customerRef !== undefined || r.did !== undefined, { message: "a requester needs a customerRef or a did" });

/** True when the order belongs to the requester, by customer reference or by DID. */
export function ownsOrder(
  order: Pick<AnySalesOrder, "customerRef" | "customerDid">,
  requester: OrderRequester
): boolean {
  const r = RequesterSchema.parse(requester);
  return (
    (r.customerRef !== undefined && order.customerRef === r.customerRef) ||
    (r.did !== undefined && order.customerDid !== undefined && order.customerDid === r.did)
  );
}

/** Orders a customer may see: their own, once the seller has confirmed them. */
export function isVisibleToCustomer(order: Pick<AnySalesOrder, "customerRef" | "customerDid" | "status">, requester: OrderRequester): boolean {
  return order.status !== "draft" && ownsOrder(order, requester);
}

// ── The projection ───────────────────────────────────────────────────────────

/**
 * Build the customer's view of their own order. Throws OrderNotVisible for someone else's order
 * and for a draft; throws ZodError if `requester` is empty.
 */
export function viewSalesOrderAsCustomer(order: AnySalesOrder, requester: OrderRequester): PublicSalesOrderView {
  if (!isVisibleToCustomer(order, requester)) throw new OrderNotVisible();

  const view = {
    orderId: order.id,
    status: order.status,
    currency: order.currency,
    placedAt: order.createdAt,
    updatedAt: order.updatedAt,
    lines: order.lines.map((l) => ({
      id: l.id,
      sku: l.sku,
      description: l.description,
      quantity: l.quantity,
      unitPrice: l.unitPriceMinor,
      amount: l.lineTotalMinor,
    })),
    total: order.totalMinor,
    ...(order.variant === "Lease"
      ? { lease: { startDate: order.leaseStartDate, endDate: order.leaseEndDate, monthlyRent: order.monthlyRentZAR } }
      : {}),
  };

  // Strict parse: any field not in the schema is an error, not a silent pass-through.
  const checked = PublicSalesOrderViewSchema.parse(view);
  // Second guard: none of the private names may be present, whatever the schema says.
  return applyConsumerProjection(checked, PRIVATE_ORDER_FIELDS) as PublicSalesOrderView;
}

/** The one-line version for a list. Same visibility rules as the full view. */
export function summariseSalesOrderForCustomer(order: AnySalesOrder, requester: OrderRequester): PublicOrderSummary {
  if (!isVisibleToCustomer(order, requester)) throw new OrderNotVisible();
  return PublicOrderSummarySchema.parse({
    orderId: order.id,
    status: order.status,
    currency: order.currency,
    placedAt: order.createdAt,
    total: order.totalMinor,
    lineCount: order.lines.length,
  });
}

// ── Invoice view ─────────────────────────────────────────────────────────────

/** Same answer for an invoice that does not exist, is someone else's, or is void. */
export class InvoiceNotVisible extends Error {
  constructor() {
    super("InvoiceNotVisible: no such invoice");
    this.name = "InvoiceNotVisible";
  }
}

export const PublicInvoiceLineSchema = z.strictObject({
  id: z.string().uuid(),
  sku: z.string(),
  description: z.string(),
  quantity: z.number(),
  unitPrice: minor,
  amount: minor,
});

export const PublicInvoiceViewSchema = z.strictObject({
  invoiceId: z.string().uuid(),
  orderId: z.string().uuid(),
  invoiceNumber: z.string(),
  status: z.enum(["issued", "paid"]),
  currency: z.string(),
  issuedAt: z.string(),
  dueAt: z.string().optional(),
  lines: z.array(PublicInvoiceLineSchema),
  total: minor,
});
export type PublicInvoiceView = z.infer<typeof PublicInvoiceViewSchema>;

/**
 * The customer's view of an invoice on their own order. Shows the invoice as it stands now
 * (an amended price is simply the price). Never shows the amendment trail: who changed it,
 * why, or what it was. A void invoice is an internal correction and is not shown.
 */
export function viewInvoiceAsCustomer(
  invoice: Pick<CustomerInvoice, "id" | "orderId" | "invoiceNumber" | "status" | "currency" | "issuedAt" | "dueAt" | "totalMinor" | "lines">,
  order: AnySalesOrder,
  requester: OrderRequester
): PublicInvoiceView {
  if (invoice.orderId !== order.id || invoice.status === "void" || !isVisibleToCustomer(order, requester)) {
    throw new InvoiceNotVisible();
  }
  const orderLine = new Map(order.lines.map((l) => [l.id, l]));

  const view = {
    invoiceId: invoice.id,
    orderId: order.id,
    invoiceNumber: invoice.invoiceNumber,
    status: invoice.status,
    currency: invoice.currency,
    issuedAt: invoice.issuedAt,
    ...(invoice.dueAt !== undefined ? { dueAt: invoice.dueAt } : {}),
    lines: invoice.lines.map((l) => {
      const ol = orderLine.get(l.orderLineId);
      if (!ol) throw new Error(`invoice ${invoice.id} bills a line that is not on order ${order.id}`);
      return { id: l.id, sku: ol.sku, description: ol.description, quantity: l.quantity, unitPrice: l.unitPriceMinor, amount: l.lineTotalMinor };
    }),
    total: invoice.totalMinor,
  };
  return applyConsumerProjection(PublicInvoiceViewSchema.parse(view), PRIVATE_ORDER_FIELDS) as PublicInvoiceView;
}

// ── Shipment status view ─────────────────────────────────────────────────────

/** What the customer is told about a delivery. The seller's internal event names are mapped to these. */
export const SHIPMENT_STATUSES = ["dispatched", "in_transit", "delivered", "delayed"] as const;
export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];

const STATUS_FOR_EVENT: Record<string, ShipmentStatus> = {
  dispatched: "dispatched",
  in_transit: "in_transit",
  received: "delivered",
  exception: "delayed",
};

const shipmentStatusOf = (kind: string): ShipmentStatus => STATUS_FOR_EVENT[kind] ?? "dispatched";

export const PublicShipmentSchema = z.strictObject({
  dispatchId: z.string().uuid(),
  dispatchedAt: z.string(),
  status: z.enum(SHIPMENT_STATUSES),
  items: z.array(z.strictObject({ sku: z.string(), description: z.string(), quantity: z.number() })),
  /** What happened and when. No places, no parties. Empty when the delivery is not tracked. */
  timeline: z.array(z.strictObject({ status: z.enum(SHIPMENT_STATUSES), at: z.string() })),
});

export const PublicShipmentStatusViewSchema = z.strictObject({
  orderId: z.string().uuid(),
  shipments: z.array(PublicShipmentSchema),
  /** Quantities not yet sent. */
  notYetSent: z.array(z.strictObject({ sku: z.string(), description: z.string(), quantity: z.number() })),
});
export type PublicShipmentStatusView = z.infer<typeof PublicShipmentStatusViewSchema>;

/** The only facts about a dispatch the view may read. Callers pass these, not whole records. */
export type DispatchFacts = {
  id: string;
  dispatchedAt: string;
  shipmentId?: string | undefined;
  lines: Array<{ orderLineId: string; quantity: number }>;
};

/**
 * Where an order's delivery stands, for the customer who placed it.
 * `timelines` maps a shipment id to its tracked events (see custodyStatusTimeline).
 */
export function viewShipmentStatusAsCustomer(
  order: AnySalesOrder,
  dispatches: readonly DispatchFacts[],
  timelines: Readonly<Record<string, ReadonlyArray<{ eventKind: string; occurredAt: string }>>>,
  requester: OrderRequester
): PublicShipmentStatusView {
  if (!isVisibleToCustomer(order, requester)) throw new OrderNotVisible();
  const orderLine = new Map(order.lines.map((l) => [l.id, l]));
  const itemOf = (orderLineId: string, quantity: number) => {
    const ol = orderLine.get(orderLineId);
    if (!ol) throw new Error(`dispatch covers a line that is not on order ${order.id}`);
    return { sku: ol.sku, description: ol.description, quantity };
  };

  const sent = new Map<string, number>();
  const shipments = [...dispatches]
    .sort((a, b) => a.dispatchedAt.localeCompare(b.dispatchedAt) || a.id.localeCompare(b.id))
    .map((d) => {
      for (const l of d.lines) sent.set(l.orderLineId, (sent.get(l.orderLineId) ?? 0) + l.quantity);
      const events = d.shipmentId !== undefined ? (timelines[d.shipmentId] ?? []) : [];
      const timeline = events.map((e) => ({ status: shipmentStatusOf(e.eventKind), at: e.occurredAt }));
      return {
        dispatchId: d.id,
        dispatchedAt: d.dispatchedAt,
        status: timeline.length > 0 ? timeline[timeline.length - 1]!.status : ("dispatched" as ShipmentStatus),
        items: d.lines.map((l) => itemOf(l.orderLineId, l.quantity)),
        timeline,
      };
    });

  const notYetSent = order.lines
    .map((l) => ({ line: l, left: l.quantity - (sent.get(l.id) ?? 0) }))
    .filter((x) => x.left > 1e-9)
    .map((x) => itemOf(x.line.id, x.left));

  return applyConsumerProjection(
    PublicShipmentStatusViewSchema.parse({ orderId: order.id, shipments, notYetSent }),
    PRIVATE_ORDER_FIELDS
  ) as PublicShipmentStatusView;
}
