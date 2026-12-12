/**
 * Order-to-Cash business rules — TASK-ERP-041.
 *
 * Pure: no I/O, no clock, no random source. Ids and timestamps are passed in.
 */

import type { InventoryTransaction } from "../plan-to-inventory/schemas.js";
import { lineTotalMinor } from "../procure-to-pay/schemas.js";
import {
  AnySalesOrderSchema, CustomerInvoiceSchema, DispatchRecordSchema, InvoiceAmendmentSchema,
  type AnySalesOrder, type CustomerInvoice, type DispatchRecord, type InvoiceAmendment,
} from "./schemas.js";

// ── Errors ────────────────────────────────────────────────────────────────────

export class OrderStateError extends Error {
  constructor(public readonly orderId: string, detail: string) {
    super(`OrderStateError: order ${orderId} ${detail}`);
    this.name = "OrderStateError";
  }
}

export class InvalidDispatch extends Error {
  constructor(public readonly reasons: string[]) {
    super(`InvalidDispatch: ${reasons.join("; ")}`);
    this.name = "InvalidDispatch";
  }
}

export class InvalidAmendment extends Error {
  constructor(public readonly reasons: string[]) {
    super(`InvalidAmendment: ${reasons.join("; ")}`);
    this.name = "InvalidAmendment";
  }
}

// ── createSalesOrder ─────────────────────────────────────────────────────────

export type LeaseTerms = { leaseStartDate: string; leaseEndDate: string; monthlyRentZAR: number };

export type CreateOrderParams = {
  id: string;
  hubId: string;
  customerRef: string;
  customerDid?: string;
  /** Set together with externalRef for an order taken through a sales channel. */
  channel?: string;
  channelKind?: string;
  externalRef?: string;
  currency: string;
  lines: Array<{ id: string; sku: string; description: string; quantity: number; unitPriceMinor: number }>;
  /** Present for a Real Estate lease: the order becomes a Lease. */
  lease?: LeaseTerms;
  now: Date;
};

/** A validated `draft` order, or a `Lease` when lease terms are given. Throws ZodError. */
export function createSalesOrder(p: CreateOrderParams): AnySalesOrder {
  const lines = p.lines.map((l) => ({ ...l, lineTotalMinor: lineTotalMinor(l.quantity, l.unitPriceMinor) }));
  const ts = p.now.toISOString();
  return AnySalesOrderSchema.parse({
    id: p.id, hubId: p.hubId, customerRef: p.customerRef,
    ...(p.customerDid !== undefined ? { customerDid: p.customerDid } : {}),
    ...(p.channel !== undefined ? { channel: p.channel } : {}),
    ...(p.channelKind !== undefined ? { channelKind: p.channelKind } : {}),
    ...(p.externalRef !== undefined ? { externalRef: p.externalRef } : {}),
    variant: p.lease ? "Lease" : "Standard", status: "draft", currency: p.currency,
    totalMinor: lines.reduce((s, l) => s + l.lineTotalMinor, 0), lines, createdAt: ts, updatedAt: ts,
    ...(p.lease ?? {}),
  });
}

// ── confirmOrder: which lines hold stock ─────────────────────────────────────

/** Verticals that sell services as well as goods; a line with no inventory item is a service line there. */
export const SERVICE_VERTICALS: ReadonlySet<string> = new Set(["Workshop", "Eatery", "RealEstate"]);

// ── dispatchOrder ────────────────────────────────────────────────────────────

export type DispatchRequestLine = { orderLineId: string; quantity: number; lotId?: string };

export type DispatchState = {
  /** Quantity already dispatched per order line. */
  dispatched: Readonly<Record<string, number>>;
  /** Quantity still reserved per order line (only lines that hold stock appear here). */
  reserved: Readonly<Record<string, number>>;
};

/**
 * Validate a (possibly partial) dispatch and build its record. Over-dispatch, an unknown
 * line, a non-confirmed order, or more than is reserved is rejected, listing every problem.
 */
export function buildDispatchRecord(
  order: AnySalesOrder,
  state: DispatchState,
  request: { lines: DispatchRequestLine[]; dispatchedBy: string; shipmentId?: string },
  ctx: { id: string; newId: () => string; now: Date }
): DispatchRecord {
  const reasons: string[] = [];
  if (order.status !== "confirmed") reasons.push(`order is '${order.status}'; only a confirmed order can be dispatched`);
  if (request.lines.length === 0) reasons.push("no lines to dispatch");

  const lineById = new Map(order.lines.map((l) => [l.id, l]));
  for (const l of request.lines) {
    const orderLine = lineById.get(l.orderLineId);
    if (!orderLine) {
      reasons.push(`line ${l.orderLineId} is not on the order`);
      continue;
    }
    const remaining = orderLine.quantity - (state.dispatched[l.orderLineId] ?? 0);
    if (l.quantity > remaining + 1e-9) reasons.push(`line ${l.orderLineId}: dispatching ${l.quantity} exceeds the ${remaining} still to send`);
    const held = state.reserved[l.orderLineId];
    if (held !== undefined && l.quantity > held + 1e-9) reasons.push(`line ${l.orderLineId}: dispatching ${l.quantity} exceeds the ${held} reserved`);
  }
  if (reasons.length > 0) throw new InvalidDispatch(reasons);

  const parsed = DispatchRecordSchema.safeParse({
    id: ctx.id, orderId: order.id, dispatchedBy: request.dispatchedBy, dispatchedAt: ctx.now.toISOString(),
    ...(request.shipmentId ? { shipmentId: request.shipmentId } : {}),
    lines: request.lines.map((l) => ({ id: ctx.newId(), orderLineId: l.orderLineId, quantity: l.quantity, ...(l.lotId ? { lotId: l.lotId } : {}) })),
  });
  if (!parsed.success) throw new InvalidDispatch(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  return parsed.data;
}

/** True when every order line has been dispatched in full. */
export function isFullyDispatched(order: AnySalesOrder, dispatched: Readonly<Record<string, number>>): boolean {
  return order.lines.every((l) => (dispatched[l.id] ?? 0) >= l.quantity - 1e-9);
}

/** One `issue` transaction (reason `sale`) per dispatched line that holds stock. */
export function dispatchToIssues(
  order: AnySalesOrder,
  record: DispatchRecord,
  inventoryIdByLine: Readonly<Record<string, string>>,
  ctx: { newId: () => string }
): InventoryTransaction[] {
  void order;
  return record.lines.flatMap((l) => {
    const inventoryId = inventoryIdByLine[l.orderLineId];
    if (inventoryId === undefined) return []; // a service line: nothing leaves stock
    return [{
      id: ctx.newId(), inventoryId, kind: "issue" as const, reason: "sale" as const, qty: -l.quantity,
      ...(l.lotId ? { lotId: l.lotId } : {}), sourceRef: record.id, actorDid: record.dispatchedBy, createdAt: record.dispatchedAt,
    }];
  });
}

// ── generateInvoice ──────────────────────────────────────────────────────────

/** Derive an invoice from a confirmed (or dispatched) order, line for line at the order's prices. */
export function deriveInvoice(
  order: AnySalesOrder,
  ctx: { id: string; invoiceNumber: string; newId: () => string; now: Date; dueAt?: string }
): CustomerInvoice {
  if (order.status !== "confirmed" && order.status !== "dispatched") {
    throw new OrderStateError(order.id, `is '${order.status}'; an invoice needs a confirmed order`);
  }
  const lines = order.lines.map((l) => ({
    id: ctx.newId(), orderLineId: l.id, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, lineTotalMinor: l.lineTotalMinor,
  }));
  return CustomerInvoiceSchema.parse({
    id: ctx.id, orderId: order.id, invoiceNumber: ctx.invoiceNumber, currency: order.currency, status: "issued",
    totalMinor: lines.reduce((s, l) => s + l.lineTotalMinor, 0), issuedAt: ctx.now.toISOString(),
    ...(ctx.dueAt ? { dueAt: ctx.dueAt } : {}), lines,
  });
}

// ── amendInvoice ─────────────────────────────────────────────────────────────

export type AmendmentRequest = {
  invoiceLineId: string;
  field: "price" | "quantity";
  newValue: number;
  reason: string;
  amendedBy: string;
};

/**
 * Apply a manual price or quantity override to an issued invoice. Returns the updated
 * invoice (line and invoice totals recomputed) and the audit record that must be stored
 * with it. A quantity above what was ordered is refused.
 */
export function applyAmendment(
  invoice: CustomerInvoice,
  orderedQuantityByLine: Readonly<Record<string, number>>,
  req: AmendmentRequest,
  ctx: { id: string; now: Date }
): { invoice: CustomerInvoice; amendment: InvoiceAmendment } {
  if (invoice.status !== "issued") throw new InvalidAmendment([`invoice is '${invoice.status}'; only an issued invoice can be amended`]);
  const line = invoice.lines.find((l) => l.id === req.invoiceLineId);
  if (!line) throw new InvalidAmendment([`line ${req.invoiceLineId} is not on the invoice`]);

  const oldValue = req.field === "price" ? line.unitPriceMinor : line.quantity;
  const amendment = InvoiceAmendmentSchema.safeParse({
    id: ctx.id, invoiceId: invoice.id, invoiceLineId: line.id, field: req.field, oldValue, newValue: req.newValue,
    reason: req.reason, amendedBy: req.amendedBy, amendedAt: ctx.now.toISOString(),
  });
  if (!amendment.success) throw new InvalidAmendment(amendment.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));

  const ordered = orderedQuantityByLine[line.orderLineId];
  if (req.field === "quantity" && ordered !== undefined && req.newValue > ordered) {
    throw new InvalidAmendment([`quantity ${req.newValue} is more than the ${ordered} ordered`]);
  }

  const lines = invoice.lines.map((l) => {
    if (l.id !== line.id) return l;
    const quantity = req.field === "quantity" ? req.newValue : l.quantity;
    const unitPriceMinor = req.field === "price" ? req.newValue : l.unitPriceMinor;
    return { ...l, quantity, unitPriceMinor, lineTotalMinor: lineTotalMinor(quantity, unitPriceMinor) };
  });
  const updated = CustomerInvoiceSchema.parse({ ...invoice, lines, totalMinor: lines.reduce((s, l) => s + l.lineTotalMinor, 0) });
  return { invoice: updated, amendment: amendment.data };
}
