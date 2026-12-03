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
import { SALES_ORDER_STATUSES, type AnySalesOrder } from "./schemas.js";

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
