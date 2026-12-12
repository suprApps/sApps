/**
 * Order-to-Cash workflow service — TASK-ERP-041.
 * Persistence around the pure rules in rules.ts. Each operation is atomic: stock,
 * reservations, records and order status commit together or not at all.
 */

import { and, asc, desc, eq, inArray, ne, or, sum } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { B2BTransaction } from "@sapps/shared-schemas";
import type { ErpDb } from "../db/client.js";
import {
  customerInvoiceLines, customerInvoices, dispatchLines, dispatchRecords, inventory, invoiceAmendments,
  leases, salesOrderLines, salesOrders, stockReservations,
} from "../db/schema.js";
import { applyInventoryTransactionsInTx, type Tx } from "../plan-to-inventory/service.js";
import { InsufficientInventory, type Shortage } from "../plan-to-inventory/rules.js";
import { MissingInventoryItem } from "../procure-to-pay/rules.js";
import { custodyStatusTimeline, dispatchShipment, type LocalDeps } from "../supply-chain/tracking.js";
import {
  buildDispatchRecord, deriveInvoice, applyAmendment, dispatchToIssues, isFullyDispatched,
  OrderStateError, SERVICE_VERTICALS,
  type AmendmentRequest, type DispatchRequestLine,
} from "./rules.js";
import {
  AnySalesOrderSchema, CustomerInvoiceSchema,
  type AnySalesOrder, type CustomerInvoice, type DispatchRecord, type InvoiceAmendment,
} from "./schemas.js";

import {
  InvoiceNotVisible, OrderNotVisible, RequesterSchema, summariseSalesOrderForCustomer, viewInvoiceAsCustomer,
  viewSalesOrderAsCustomer, viewShipmentStatusAsCustomer,
  type DispatchFacts, type OrderRequester, type PublicInvoiceView, type PublicOrderSummary, type PublicSalesOrderView,
  type PublicShipmentStatusView,
} from "./publicView.js";

type Conn = ErpDb | Tx;

export class OrderNotFound extends Error {
  constructor(public readonly orderId: string) {
    super(`OrderNotFound: ${orderId}`);
    this.name = "OrderNotFound";
  }
}

export class InvoiceNotFound extends Error {
  constructor(public readonly invoiceId: string) {
    super(`InvoiceNotFound: ${invoiceId}`);
    this.name = "InvoiceNotFound";
  }
}

export class InvoiceAlreadyExists extends Error {
  constructor(public readonly orderId: string) {
    super(`InvoiceAlreadyExists: order ${orderId} already has an invoice`);
    this.name = "InvoiceAlreadyExists";
  }
}

/** The dispatch is stored, but the supply-chain event could not be created or sent. */
export class ShipmentEventFailed extends Error {
  constructor(public readonly dispatchId: string, public readonly shipmentId: string, public readonly cause: unknown) {
    super(`ShipmentEventFailed: dispatch ${dispatchId} is stored; shipment ${shipmentId} was not created (${String(cause)})`);
    this.name = "ShipmentEventFailed";
  }
}

// ── Load / save ──────────────────────────────────────────────────────────────

export function loadSalesOrder(db: Conn, orderId: string): AnySalesOrder {
  const o = db.select().from(salesOrders).where(eq(salesOrders.id, orderId)).get();
  if (!o) throw new OrderNotFound(orderId);
  const lines = db.select().from(salesOrderLines).where(eq(salesOrderLines.orderId, orderId)).orderBy(asc(salesOrderLines.position)).all();
  const lease = o.variant === "Lease" ? db.select().from(leases).where(eq(leases.orderId, orderId)).get() : undefined;
  return AnySalesOrderSchema.parse({
    id: o.id, hubId: o.hubId, customerRef: o.customerRef, ...(o.customerDid ? { customerDid: o.customerDid } : {}),
    ...(o.channel !== null ? { channel: o.channel, externalRef: o.externalRef, ...(o.channelKind ? { channelKind: o.channelKind } : {}) } : {}),
    variant: o.variant, status: o.status, currency: o.currency, totalMinor: o.totalMinor,
    createdAt: o.createdAt, updatedAt: o.updatedAt,
    lines: lines.map((l) => ({
      id: l.id, sku: l.sku, description: l.description, quantity: l.quantity,
      unitPriceMinor: l.unitPriceMinor, lineTotalMinor: l.lineTotalMinor,
    })),
    ...(lease ? { leaseStartDate: lease.leaseStartDate, leaseEndDate: lease.leaseEndDate, monthlyRentZAR: lease.monthlyRentZAR } : {}),
  });
}

/** Validate and store an order (and its lease terms). */
export function saveSalesOrder(db: ErpDb, input: unknown): AnySalesOrder {
  const o = AnySalesOrderSchema.parse(input);
  db.transaction((tx) => {
    tx.insert(salesOrders).values({
      id: o.id, hubId: o.hubId, customerRef: o.customerRef, customerDid: o.customerDid ?? null,
      channel: o.channel ?? null, channelKind: o.channelKind ?? null, externalRef: o.externalRef ?? null, variant: o.variant,
      status: o.status, currency: o.currency, totalMinor: o.totalMinor, createdAt: o.createdAt, updatedAt: o.updatedAt,
    }).run();
    o.lines.forEach((l, position) => {
      tx.insert(salesOrderLines).values({
        id: l.id, orderId: o.id, sku: l.sku, description: l.description, quantity: l.quantity,
        unitPriceMinor: l.unitPriceMinor, lineTotalMinor: l.lineTotalMinor, position,
      }).run();
    });
    if (o.variant === "Lease") {
      tx.insert(leases).values({
        orderId: o.id, leaseStartDate: o.leaseStartDate, leaseEndDate: o.leaseEndDate, monthlyRentZAR: o.monthlyRentZAR,
      }).run();
    }
  });
  return o;
}

export function loadInvoice(db: Conn, invoiceId: string): CustomerInvoice {
  const inv = db.select().from(customerInvoices).where(eq(customerInvoices.id, invoiceId)).get();
  if (!inv) throw new InvoiceNotFound(invoiceId);
  const lines = db.select().from(customerInvoiceLines).where(eq(customerInvoiceLines.invoiceId, invoiceId)).orderBy(asc(customerInvoiceLines.position)).all();
  return CustomerInvoiceSchema.parse({
    id: inv.id, orderId: inv.orderId, invoiceNumber: inv.invoiceNumber, currency: inv.currency, status: inv.status,
    totalMinor: inv.totalMinor, issuedAt: inv.issuedAt, ...(inv.dueAt ? { dueAt: inv.dueAt } : {}),
    lines: lines.map((l) => ({
      id: l.id, orderLineId: l.orderLineId, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, lineTotalMinor: l.lineTotalMinor,
    })),
  });
}

function setOrderStatus(db: Conn, orderId: string, from: string, to: string, at: string): void {
  const changed = db.update(salesOrders).set({ status: to, updatedAt: at })
    .where(and(eq(salesOrders.id, orderId), eq(salesOrders.status, from))).run().changes;
  if (changed !== 1) throw new OrderStateError(orderId, `changed status during the operation (expected '${from}')`);
}

function dispatchedByLine(db: Conn, orderId: string): Record<string, number> {
  const rows = db.select({ orderLineId: dispatchLines.orderLineId, q: sum(dispatchLines.quantity) })
    .from(dispatchLines).innerJoin(dispatchRecords, eq(dispatchLines.dispatchId, dispatchRecords.id))
    .where(eq(dispatchRecords.orderId, orderId)).groupBy(dispatchLines.orderLineId).all();
  return Object.fromEntries(rows.map((r) => [r.orderLineId, Number(r.q ?? 0)]));
}

function inventoryIdBySku(db: Conn, hubId: string, skus: string[]): Record<string, string> {
  if (skus.length === 0) return {};
  const items = db.select({ id: inventory.id, sku: inventory.sku }).from(inventory)
    .where(and(eq(inventory.hubId, hubId), inArray(inventory.sku, skus))).all();
  return Object.fromEntries(items.map((i) => [i.sku, i.id]));
}

// ── confirmOrder ─────────────────────────────────────────────────────────────

export type ConfirmDeps = {
  /** The selling Hub's vertical. Workshop, Eatery and RealEstate treat a line with no inventory item as a service. */
  vertical: B2BTransaction["vertical"];
  now?: Date;
  newId?: () => string;
};

export type ConfirmResult = {
  /** Order lines that now hold stock, and how much. */
  reservations: Array<{ orderLineId: string; inventoryId: string; quantity: number }>;
  /** Order lines treated as services: nothing reserved. */
  serviceLines: string[];
};

/**
 * draft -> confirmed. Reserves stock for every goods line, or fails with
 * InsufficientInventory listing every shortage (nothing reserved, order stays draft).
 * Available stock is on-hand minus what other orders already hold.
 */
export function confirmOrder(db: ErpDb, orderId: string, deps: ConfirmDeps): ConfirmResult {
  const now = (deps.now ?? new Date()).toISOString();

  return db.transaction((tx) => {
    const order = loadSalesOrder(tx, orderId);
    if (order.status !== "draft") throw new OrderStateError(orderId, `is '${order.status}'; only a draft order can be confirmed`);

    const itemBySku = inventoryIdBySku(tx, order.hubId, [...new Set(order.lines.map((l) => l.sku))]);
    const goods: Array<{ lineId: string; inventoryId: string; quantity: number }> = [];
    const serviceLines: string[] = [];
    for (const l of order.lines) {
      const inventoryId = itemBySku[l.sku];
      if (inventoryId !== undefined) goods.push({ lineId: l.id, inventoryId, quantity: l.quantity });
      else if (SERVICE_VERTICALS.has(deps.vertical)) serviceLines.push(l.id);
      else throw new MissingInventoryItem(l.sku);
    }

    // Check availability per inventory item (several lines may draw on the same item).
    const needed = new Map<string, number>();
    for (const g of goods) needed.set(g.inventoryId, (needed.get(g.inventoryId) ?? 0) + g.quantity);
    const shortages: Shortage[] = [];
    for (const [inventoryId, required] of needed) {
      const onHand = tx.select({ q: inventory.qtyOnHand }).from(inventory).where(eq(inventory.id, inventoryId)).get()!.q;
      const held = Number(tx.select({ q: sum(stockReservations.reserved) }).from(stockReservations)
        .where(eq(stockReservations.inventoryId, inventoryId)).get()?.q ?? 0);
      const available = onHand - held;
      if (available < required - 1e-9) shortages.push({ inventoryId, required, available });
    }
    if (shortages.length > 0) throw new InsufficientInventory(shortages);

    for (const g of goods) {
      tx.insert(stockReservations).values({
        id: (deps.newId ?? randomUUID)(), orderId, orderLineId: g.lineId, inventoryId: g.inventoryId,
        quantity: g.quantity, reserved: g.quantity, createdAt: now, updatedAt: now,
      }).run();
    }
    setOrderStatus(tx, orderId, "draft", "confirmed", now);

    return {
      reservations: goods.map((g) => ({ orderLineId: g.lineId, inventoryId: g.inventoryId, quantity: g.quantity })),
      serviceLines,
    };
  });
}

/** Stock currently held for an order line (0 for a service line or after full dispatch). */
export function reservedForLine(db: Conn, orderLineId: string): number {
  return db.select({ r: stockReservations.reserved }).from(stockReservations).where(eq(stockReservations.orderLineId, orderLineId)).get()?.r ?? 0;
}

// ── dispatchOrder ────────────────────────────────────────────────────────────

export type OrderDispatchDeps = {
  newId: () => string;
  now?: Date;
  /**
   * Supply-chain tracking. When given and the order has a `customerDid`, the dispatch
   * creates a shipment (custody event 1) and sends it to the customer Hub.
   */
  shipping?: LocalDeps;
};

export type DispatchResult = {
  record: DispatchRecord;
  inventoryTransactionIds: string[];
  orderStatus: string;
};

/**
 * Dispatch some or all of a confirmed order. Lowers the reservation, takes the goods out of
 * stock (`issue`, reason `sale`), stores the DispatchRecord, and marks the order `dispatched`
 * once every line has gone. A shipment event is emitted after the records are stored; if that
 * fails the dispatch stays stored and ShipmentEventFailed is thrown.
 */
export function dispatchOrder(
  db: ErpDb,
  orderId: string,
  request: { lines: DispatchRequestLine[]; dispatchedBy: string },
  deps: OrderDispatchDeps
): DispatchResult {
  const now = deps.now ?? new Date();
  const stamp = now.toISOString();
  const shipmentId = deps.shipping ? deps.newId() : undefined;

  const result = db.transaction((tx) => {
    const order = loadSalesOrder(tx, orderId);
    const reservations = tx.select().from(stockReservations).where(eq(stockReservations.orderId, orderId)).all();
    const dispatched = dispatchedByLine(tx, orderId);
    const reserved = Object.fromEntries(reservations.map((r) => [r.orderLineId, r.reserved]));
    const willShip = Boolean(deps.shipping && order.customerDid);

    const record = buildDispatchRecord(order, { dispatched, reserved }, {
      ...request, ...(willShip && shipmentId ? { shipmentId } : {}),
    }, { id: deps.newId(), newId: deps.newId, now });

    tx.insert(dispatchRecords).values({
      id: record.id, orderId, dispatchedBy: record.dispatchedBy, dispatchedAt: record.dispatchedAt, shipmentId: record.shipmentId ?? null,
    }).run();
    for (const l of record.lines) {
      tx.insert(dispatchLines).values({ id: l.id, dispatchId: record.id, orderLineId: l.orderLineId, quantity: l.quantity, lotId: l.lotId ?? null }).run();
    }

    // Lower the reservation of each goods line, then take the goods out of stock.
    const itemByLine: Record<string, string> = {};
    for (const l of record.lines) {
      const res = reservations.find((r) => r.orderLineId === l.orderLineId);
      if (!res) continue;
      itemByLine[l.orderLineId] = res.inventoryId;
      const changed = tx.update(stockReservations)
        .set({ reserved: res.reserved - l.quantity, updatedAt: stamp })
        .where(and(eq(stockReservations.id, res.id), eq(stockReservations.reserved, res.reserved))).run().changes;
      if (changed !== 1) throw new OrderStateError(orderId, "reservation changed during dispatch");
    }
    const issues = dispatchToIssues(order, record, itemByLine, { newId: deps.newId });
    applyInventoryTransactionsInTx(tx, issues, { now });

    const after = { ...dispatched };
    for (const l of record.lines) after[l.orderLineId] = (after[l.orderLineId] ?? 0) + l.quantity;
    let orderStatus: string = order.status;
    if (isFullyDispatched(order, after)) {
      setOrderStatus(tx, orderId, "confirmed", "dispatched", stamp);
      orderStatus = "dispatched";
    }
    return { record, inventoryTransactionIds: issues.map((i) => i.id), orderStatus, to: willShip ? order.customerDid : undefined };
  });

  if (deps.shipping && result.to && result.record.shipmentId) {
    try {
      dispatchShipment(db, result.record.shipmentId, { toHub: result.to }, deps.shipping);
    } catch (err) {
      throw new ShipmentEventFailed(result.record.id, result.record.shipmentId, err);
    }
  }
  return { record: result.record, inventoryTransactionIds: result.inventoryTransactionIds, orderStatus: result.orderStatus };
}

// ── generateInvoice ──────────────────────────────────────────────────────────

export type OrderInvoiceDeps = { newId: () => string; invoiceNumber: string; now?: Date; dueAt?: string };

/** Derive and store an invoice from a confirmed (or dispatched) order. One live invoice per order. */
export function generateInvoice(db: ErpDb, orderId: string, deps: OrderInvoiceDeps): CustomerInvoice {
  const now = deps.now ?? new Date();
  return db.transaction((tx) => {
    const order = loadSalesOrder(tx, orderId);
    const existing = tx.select({ id: customerInvoices.id }).from(customerInvoices)
      .where(and(eq(customerInvoices.orderId, orderId), ne(customerInvoices.status, "void"))).get();
    if (existing) throw new InvoiceAlreadyExists(orderId);

    const invoice = deriveInvoice(order, { id: deps.newId(), invoiceNumber: deps.invoiceNumber, newId: deps.newId, now, ...(deps.dueAt ? { dueAt: deps.dueAt } : {}) });
    tx.insert(customerInvoices).values({
      id: invoice.id, orderId, invoiceNumber: invoice.invoiceNumber, currency: invoice.currency, status: invoice.status,
      totalMinor: invoice.totalMinor, issuedAt: invoice.issuedAt, dueAt: invoice.dueAt ?? null,
    }).run();
    // A dispatched order is now invoiced. A confirmed order keeps its status so it can still be dispatched.
    if (order.status === "dispatched") setOrderStatus(tx, orderId, "dispatched", "invoiced", now.toISOString());
    invoice.lines.forEach((l, position) => {
      tx.insert(customerInvoiceLines).values({
        id: l.id, invoiceId: invoice.id, orderLineId: l.orderLineId, quantity: l.quantity,
        unitPriceMinor: l.unitPriceMinor, lineTotalMinor: l.lineTotalMinor, position,
      }).run();
    });
    return invoice;
  });
}

// ── amendInvoice ─────────────────────────────────────────────────────────────

/**
 * Manually change an issued invoice line's price or quantity. The change and its audit
 * record (who, why, old and new value) are stored together; the audit table is append-only.
 */
export function amendInvoice(
  db: ErpDb,
  invoiceId: string,
  change: AmendmentRequest,
  deps: { newId: () => string; now?: Date }
): { invoice: CustomerInvoice; amendment: InvoiceAmendment } {
  const now = deps.now ?? new Date();
  return db.transaction((tx) => {
    const invoice = loadInvoice(tx, invoiceId);
    const order = loadSalesOrder(tx, invoice.orderId);
    const ordered = Object.fromEntries(order.lines.map((l) => [l.id, l.quantity]));
    const { invoice: updated, amendment } = applyAmendment(invoice, ordered, change, { id: deps.newId(), now });

    const line = updated.lines.find((l) => l.id === change.invoiceLineId)!;
    tx.update(customerInvoiceLines)
      .set({ quantity: line.quantity, unitPriceMinor: line.unitPriceMinor, lineTotalMinor: line.lineTotalMinor })
      .where(eq(customerInvoiceLines.id, line.id)).run();
    tx.update(customerInvoices).set({ totalMinor: updated.totalMinor })
      .where(and(eq(customerInvoices.id, invoiceId), eq(customerInvoices.status, "issued"))).run();
    tx.insert(invoiceAmendments).values({
      id: amendment.id, invoiceId, invoiceLineId: amendment.invoiceLineId, field: amendment.field,
      oldValue: amendment.oldValue, newValue: amendment.newValue, reason: amendment.reason,
      amendedBy: amendment.amendedBy, amendedAt: amendment.amendedAt,
    }).run();
    return { invoice: updated, amendment };
  });
}

// ── Customer-facing reads ────────────────────────────────────────────────────

/**
 * A customer's view of one of their own orders. Throws OrderNotVisible when the order does not
 * exist, belongs to someone else, or is still a draft: all three look the same.
 * `requester` must come from the customer's authenticated session.
 */
export function getOrderForCustomer(db: Conn, orderId: string, requester: OrderRequester): PublicSalesOrderView {
  let order: AnySalesOrder;
  try {
    order = loadSalesOrder(db, orderId);
  } catch (error) {
    if (error instanceof OrderNotFound) throw new OrderNotVisible();
    throw error;
  }
  return viewSalesOrderAsCustomer(order, requester);
}

/** A customer's own orders, newest first, without drafts. `limit` is 1 to 200 (default 50). */
export function listOrdersForCustomer(db: Conn, requester: OrderRequester, limit = 50): PublicOrderSummary[] {
  const who = RequesterSchema.parse(requester);
  const take = Math.min(Math.max(Math.trunc(limit) || 50, 1), 200);

  const owns = [
    ...(who.customerRef !== undefined ? [eq(salesOrders.customerRef, who.customerRef)] : []),
    ...(who.did !== undefined ? [eq(salesOrders.customerDid, who.did)] : []),
  ];
  const rows = db.select({ id: salesOrders.id }).from(salesOrders)
    .where(and(ne(salesOrders.status, "draft"), or(...owns)))
    .orderBy(desc(salesOrders.createdAt), desc(salesOrders.id))
    .limit(take).all();

  return rows.map((r) => summariseSalesOrderForCustomer(loadSalesOrder(db, r.id), requester));
}

/**
 * One invoice on a customer's own order. Missing, someone else's, and void all throw the same
 * InvoiceNotVisible.
 */
export function getInvoiceForCustomer(db: Conn, invoiceId: string, requester: OrderRequester): PublicInvoiceView {
  try {
    const invoice = loadInvoice(db, invoiceId);
    return viewInvoiceAsCustomer(invoice, loadSalesOrder(db, invoice.orderId), requester);
  } catch (error) {
    if (error instanceof InvoiceNotFound || error instanceof OrderNotFound || error instanceof OrderNotVisible) {
      throw new InvoiceNotVisible();
    }
    throw error;
  }
}

/** The customer's invoices for one of their orders, oldest first, without void ones. */
export function listInvoicesForCustomer(db: Conn, orderId: string, requester: OrderRequester): PublicInvoiceView[] {
  let order: AnySalesOrder;
  try {
    order = loadSalesOrder(db, orderId);
  } catch (error) {
    if (error instanceof OrderNotFound) throw new OrderNotVisible();
    throw error;
  }
  viewSalesOrderAsCustomer(order, requester); // throws OrderNotVisible for non-owner or draft
  const rows = db.select({ id: customerInvoices.id }).from(customerInvoices)
    .where(and(eq(customerInvoices.orderId, orderId), ne(customerInvoices.status, "void")))
    .orderBy(asc(customerInvoices.issuedAt), asc(customerInvoices.invoiceNumber)).all();
  return rows.map((r) => viewInvoiceAsCustomer(loadInvoice(db, r.id), order, requester));
}

/** Where the delivery of a customer's own order stands. */
export function getShipmentStatusForCustomer(db: Conn, orderId: string, requester: OrderRequester): PublicShipmentStatusView {
  let order: AnySalesOrder;
  try {
    order = loadSalesOrder(db, orderId);
  } catch (error) {
    if (error instanceof OrderNotFound) throw new OrderNotVisible();
    throw error;
  }
  viewSalesOrderAsCustomer(order, requester); // ownership and draft check before reading dispatches

  const records = db.select().from(dispatchRecords).where(eq(dispatchRecords.orderId, orderId)).all();
  const dispatches: DispatchFacts[] = records.map((r) => ({
    id: r.id,
    dispatchedAt: r.dispatchedAt,
    ...(r.shipmentId ? { shipmentId: r.shipmentId } : {}),
    lines: db.select({ orderLineId: dispatchLines.orderLineId, quantity: dispatchLines.quantity })
      .from(dispatchLines).where(eq(dispatchLines.dispatchId, r.id)).all(),
  }));
  const timelines: Record<string, Array<{ eventKind: string; occurredAt: string }>> = {};
  for (const d of dispatches) {
    if (d.shipmentId !== undefined) timelines[d.shipmentId] = custodyStatusTimeline(db, d.shipmentId);
  }
  return viewShipmentStatusAsCustomer(order, dispatches, timelines, requester);
}