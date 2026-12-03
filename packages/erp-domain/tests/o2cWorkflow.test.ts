// TASK-ERP-041 — O2C workflow: confirm (reserve), dispatch, invoice, amend
import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import {
  crdtChanges, customerInvoices, dispatchRecords, inventory, inventoryTransactions, invoiceAmendments,
  salesOrders, stockReservations,
} from "../src/db/schema.js";
import {
  createSalesOrder, buildDispatchRecord, dispatchToIssues, isFullyDispatched, deriveInvoice, applyAmendment,
  OrderStateError, InvalidDispatch, InvalidAmendment,
} from "../src/order-to-cash/rules.js";
import {
  saveSalesOrder, loadSalesOrder, loadInvoice, confirmOrder, dispatchOrder, generateInvoice, amendInvoice,
  reservedForLine, OrderNotFound, InvoiceNotFound, InvoiceAlreadyExists, ShipmentEventFailed,
} from "../src/order-to-cash/service.js";
import { InsufficientInventory } from "../src/plan-to-inventory/rules.js";
import { MissingInventoryItem } from "../src/procure-to-pay/rules.js";
import type { B2BCommandBus } from "../src/procure-to-pay/service.js";
import { queryCustodyChain } from "../src/supply-chain/tracking.js";
import { makeIdentity } from "./helpers/custody.js";

// Earlier than any real clock reading, so service calls that default `now` never precede the order.
const NOW = new Date("2026-12-01T10:00:00.000Z");
const ACTOR = "did:key:z6MkActor";
const CUSTOMER = makeIdentity();
const SELLER = makeIdentity();

const L1 = randomUUID();
const L2 = randomUUID();

function setup(opts: { stock?: Record<string, number>; skus?: string[] } = {}) {
  const db = createErpDb(":memory:");
  runMigrations(db);
  const stock = opts.stock ?? { WIDGET: 100, GADGET: 10 };
  for (const [sku, qty] of Object.entries(stock)) {
    db.insert(inventory).values({ id: `inv-${sku}`, hubId: "shop", sku, description: sku, qtyOnHand: qty, unit: "ea", updatedAt: "x" }).run();
  }
  return db;
}
type Db = ReturnType<typeof setup>;

const mkOrder = (db: Db, over: Partial<Parameters<typeof createSalesOrder>[0]> = {}) => {
  const order = createSalesOrder({
    id: randomUUID(), hubId: "shop", customerRef: "cust-1", currency: "ZAR", now: NOW,
    lines: [
      { id: L1, sku: "WIDGET", description: "Widget", quantity: 10, unitPriceMinor: 2_500 },
      { id: L2, sku: "GADGET", description: "Gadget", quantity: 3, unitPriceMinor: 500 },
    ],
    ...over,
  });
  // Fresh line ids per order so several orders can share a database.
  saveSalesOrder(db, order);
  return order;
};

/** Unique line ids per call, since order lines are globally unique. */
const lines = (...spec: Array<[string, number, number]>) =>
  spec.map(([sku, quantity, unitPriceMinor]) => ({ id: randomUUID(), sku, description: sku, quantity, unitPriceMinor }));

const stockOf = (db: Db, sku: string) => db.select().from(inventory).where(eq(inventory.sku, sku)).get()!.qtyOnHand;
const status = (db: Db, id: string) => db.select().from(salesOrders).where(eq(salesOrders.id, id)).get()!.status;

describe("createSalesOrder", () => {
  it("builds a draft order with computed totals, or a Lease when terms are given", () => {
    const o = createSalesOrder({ id: randomUUID(), hubId: "h", customerRef: "c", currency: "ZAR", now: NOW, lines: lines(["A", 2, 150]) });
    expect(o).toMatchObject({ variant: "Standard", status: "draft", totalMinor: 300 });
    const l = createSalesOrder({
      id: randomUUID(), hubId: "h", customerRef: "tenant", currency: "ZAR", now: NOW, lines: lines(["Rent", 1, 850_000]),
      lease: { leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: 850_000 },
    });
    expect(l).toMatchObject({ variant: "Lease", leaseStartDate: "2027-01-01", monthlyRentZAR: 850_000 });
  });

  it("rejects bad input, including a lease that ends before it starts", () => {
    expect(() => createSalesOrder({ id: randomUUID(), hubId: "h", customerRef: "c", currency: "ZAR", now: NOW, lines: [] })).toThrow();
    expect(() => createSalesOrder({
      id: randomUUID(), hubId: "h", customerRef: "c", currency: "ZAR", now: NOW, lines: lines(["A", 1, 1]),
      lease: { leaseStartDate: "2027-06-01", leaseEndDate: "2027-01-01", monthlyRentZAR: 1 },
    })).toThrow();
  });
});

describe("confirmOrder: reserves stock", () => {
  it("reserves exactly the ordered quantity per line and marks the order confirmed", () => {
    const db = setup();
    const o = mkOrder(db);
    const r = confirmOrder(db, o.id, { vertical: "Reseller", now: NOW });

    expect(r.reservations).toEqual([
      { orderLineId: L1, inventoryId: "inv-WIDGET", quantity: 10 },
      { orderLineId: L2, inventoryId: "inv-GADGET", quantity: 3 },
    ]);
    expect(reservedForLine(db, L1)).toBe(10);
    expect(reservedForLine(db, L2)).toBe(3);
    expect(stockOf(db, "WIDGET")).toBe(100); // reserved, not yet removed
    expect(status(db, o.id)).toBe("confirmed");
  });

  it("counts what other orders already hold when checking availability", () => {
    const db = setup({ stock: { WIDGET: 15 } });
    const a = mkOrder(db, { lines: lines(["WIDGET", 10, 100]) });
    confirmOrder(db, a.id, { vertical: "Reseller" });
    const b = mkOrder(db, { lines: lines(["WIDGET", 6, 100]) });

    let err: unknown;
    try { confirmOrder(db, b.id, { vertical: "Reseller" }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(InsufficientInventory);
    expect((err as InsufficientInventory).shortages).toEqual([{ inventoryId: "inv-WIDGET", required: 6, available: 5 }]);
    expect(status(db, b.id)).toBe("draft");
    expect(db.select().from(stockReservations).all()).toHaveLength(1); // only the first order's

    const small = mkOrder(db, { lines: lines(["WIDGET", 5, 100]) });
    expect(() => confirmOrder(db, small.id, { vertical: "Reseller" })).not.toThrow(); // exactly what is left
  });

  it("adds up several lines drawing on the same item, and reports every shortage at once", () => {
    const db = setup({ stock: { WIDGET: 10, GADGET: 1 } });
    const o = mkOrder(db, { lines: lines(["WIDGET", 6, 1], ["WIDGET", 6, 1], ["GADGET", 2, 1]) });
    let err: unknown;
    try { confirmOrder(db, o.id, { vertical: "Reseller" }); } catch (e) { err = e; }
    expect((err as InsufficientInventory).shortages).toEqual([
      { inventoryId: "inv-WIDGET", required: 12, available: 10 },
      { inventoryId: "inv-GADGET", required: 2, available: 1 },
    ]);
    expect(db.select().from(stockReservations).all()).toHaveLength(0);
  });

  it("only a draft order can be confirmed", () => {
    const db = setup();
    const o = mkOrder(db);
    confirmOrder(db, o.id, { vertical: "Reseller" });
    expect(() => confirmOrder(db, o.id, { vertical: "Reseller" })).toThrow(OrderStateError);
    expect(() => confirmOrder(db, randomUUID(), { vertical: "Reseller" })).toThrow(OrderNotFound);
  });

  it("a goods vertical needs an inventory item for every line; service verticals treat a missing item as a service", () => {
    const db = setup({ stock: { PART: 5 } });
    const mixed = lines(["PART", 2, 100], ["LABOUR", 1, 5_000]);
    const a = mkOrder(db, { lines: mixed });
    expect(() => confirmOrder(db, a.id, { vertical: "Reseller" })).toThrow(MissingInventoryItem);
    expect(status(db, a.id)).toBe("draft");

    const b = mkOrder(db, { lines: lines(["PART", 2, 100], ["LABOUR", 1, 5_000]) });
    const r = confirmOrder(db, b.id, { vertical: "Workshop" });
    expect(r.reservations).toHaveLength(1);
    expect(r.serviceLines).toHaveLength(1);
    expect(status(db, b.id)).toBe("confirmed");
  });
});

describe("dispatchOrder: lowers the reservation", () => {
  const confirmed = (db: Db, over: Partial<Parameters<typeof createSalesOrder>[0]> = {}) => {
    const o = mkOrder(db, over);
    confirmOrder(db, o.id, { vertical: "Reseller", now: NOW });
    return o;
  };

  it("a partial dispatch lowers the reservation and stock by the dispatched quantity", () => {
    const db = setup();
    const o = confirmed(db);
    const r = dispatchOrder(db, o.id, { dispatchedBy: ACTOR, lines: [{ orderLineId: L1, quantity: 4 }] }, { newId: randomUUID, now: NOW });

    expect(reservedForLine(db, L1)).toBe(6);
    expect(reservedForLine(db, L2)).toBe(3); // untouched
    expect(stockOf(db, "WIDGET")).toBe(96);
    expect(stockOf(db, "GADGET")).toBe(10);
    expect(r.orderStatus).toBe("confirmed"); // not everything has gone yet

    const tx = db.select().from(inventoryTransactions).where(eq(inventoryTransactions.id, r.inventoryTransactionIds[0]!)).get()!;
    expect(tx).toMatchObject({ kind: "issue", reason: "sale", qty: -4, inventoryId: "inv-WIDGET", sourceRef: r.record.id, actorDid: ACTOR });
    expect(db.select().from(dispatchRecords).all()).toHaveLength(1);
    expect(db.select().from(crdtChanges).all()).toHaveLength(1); // one CRDT change per stock movement
  });

  it("dispatching the rest empties the reservation and marks the order dispatched", () => {
    const db = setup();
    const o = confirmed(db);
    dispatchOrder(db, o.id, { dispatchedBy: ACTOR, lines: [{ orderLineId: L1, quantity: 4 }] }, { newId: randomUUID });
    const r = dispatchOrder(db, o.id, {
      dispatchedBy: ACTOR, lines: [{ orderLineId: L1, quantity: 6 }, { orderLineId: L2, quantity: 3, lotId: randomUUID() }],
    }, { newId: randomUUID });

    expect(r.orderStatus).toBe("dispatched");
    expect(status(db, o.id)).toBe("dispatched");
    expect(reservedForLine(db, L1)).toBe(0);
    expect(reservedForLine(db, L2)).toBe(0);
    expect(stockOf(db, "WIDGET")).toBe(90);
    expect(stockOf(db, "GADGET")).toBe(7);
    expect(r.record.lines.find((l) => l.orderLineId === L2)!.lotId).toBeDefined();
  });

  it("rejects over-dispatch, unknown lines, empty requests and unconfirmed orders; nothing changes", () => {
    const db = setup();
    const o = confirmed(db);
    const send = (lines: Array<{ orderLineId: string; quantity: number }>, id = o.id) =>
      () => dispatchOrder(db, id, { dispatchedBy: ACTOR, lines }, { newId: randomUUID });
    expect(send([{ orderLineId: L1, quantity: 11 }])).toThrow(/exceeds the 10 still to send/);
    expect(send([{ orderLineId: randomUUID(), quantity: 1 }])).toThrow(/not on the order/);
    expect(send([])).toThrow(InvalidDispatch);
    expect(send([{ orderLineId: L1, quantity: 0 }])).toThrow(InvalidDispatch);

    const draft = mkOrder(db, { lines: lines(["WIDGET", 1, 1]) });
    expect(send([{ orderLineId: draft.lines[0]!.id, quantity: 1 }], draft.id)).toThrow(/only a confirmed order/);

    dispatchOrder(db, o.id, { dispatchedBy: ACTOR, lines: [{ orderLineId: L1, quantity: 10 }] }, { newId: randomUUID });
    expect(send([{ orderLineId: L1, quantity: 1 }])).toThrow(/exceeds/); // already fully sent
    expect(stockOf(db, "WIDGET")).toBe(90);
    expect(db.select().from(dispatchRecords).all()).toHaveLength(1);
  });

  it("a service line leaves no stock movement", () => {
    const db = setup({ stock: { PART: 5 } });
    const o = mkOrder(db, { lines: lines(["PART", 1, 100], ["LABOUR", 2, 5_000]) });
    confirmOrder(db, o.id, { vertical: "Workshop" });
    const [part, labour] = o.lines;
    const r = dispatchOrder(db, o.id, { dispatchedBy: ACTOR, lines: [{ orderLineId: part!.id, quantity: 1 }, { orderLineId: labour!.id, quantity: 2 }] }, { newId: randomUUID });
    expect(r.inventoryTransactionIds).toHaveLength(1);
    expect(r.orderStatus).toBe("dispatched");
    expect(stockOf(db, "PART")).toBe(4);
  });

  describe("supply-chain event", () => {
    const shippingDeps = (emit: B2BCommandBus["emit"]) => ({
      bus: { emit } as B2BCommandBus, myDid: SELLER.did, vertical: "Reseller" as const, sign: SELLER.sign, newId: randomUUID, now: () => NOW,
    });

    it("creates shipment event 1 and sends it to the customer Hub", () => {
      const db = setup();
      const o = confirmed(db, { customerDid: CUSTOMER.did });
      const emit = vi.fn();
      const r = dispatchOrder(db, o.id, { dispatchedBy: ACTOR, lines: [{ orderLineId: L1, quantity: 10 }] }, { newId: randomUUID, now: NOW, shipping: shippingDeps(emit) });

      expect(r.record.shipmentId).toBeDefined();
      const chain = queryCustodyChain(db, r.record.shipmentId!, SELLER.did);
      expect(chain.events).toHaveLength(1);
      expect(chain.events[0]).toMatchObject({ eventKind: "dispatched", fromHub: SELLER.did, toHub: CUSTOMER.did });
      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit.mock.calls[0]![1].toHubDID).toBe(CUSTOMER.did);
      expect(db.select().from(dispatchRecords).get()!.shipmentId).toBe(r.record.shipmentId);
    });

    it("sends no shipment event when the customer is not a Hub or shipping is not configured", () => {
      const db = setup();
      const emit = vi.fn();
      const a = confirmed(db); // no customerDid
      const ra = dispatchOrder(db, a.id, { dispatchedBy: ACTOR, lines: [{ orderLineId: L1, quantity: 1 }] }, { newId: randomUUID, shipping: shippingDeps(emit) });
      expect(ra.record.shipmentId).toBeUndefined();

      const bLines = lines(["WIDGET", 1, 1]);
      const b = mkOrder(db, { customerDid: CUSTOMER.did, lines: bLines });
      confirmOrder(db, b.id, { vertical: "Reseller" });
      const rb = dispatchOrder(db, b.id, { dispatchedBy: ACTOR, lines: [{ orderLineId: bLines[0]!.id, quantity: 1 }] }, { newId: randomUUID }); // no shipping deps
      expect(rb.record.shipmentId).toBeUndefined();
      expect(emit).not.toHaveBeenCalled();
    });

    it("keeps the dispatch stored and reports ShipmentEventFailed when the event cannot be sent", () => {
      const db = setup();
      const o = confirmed(db, { customerDid: CUSTOMER.did });
      const emit = vi.fn(() => { throw new Error("bus down"); });
      let err: unknown;
      try {
        dispatchOrder(db, o.id, { dispatchedBy: ACTOR, lines: [{ orderLineId: L1, quantity: 10 }] }, { newId: randomUUID, shipping: shippingDeps(emit) });
      } catch (e) { err = e; }
      expect(err).toBeInstanceOf(ShipmentEventFailed);
      expect(db.select().from(dispatchRecords).all()).toHaveLength(1);
      expect(stockOf(db, "WIDGET")).toBe(90);
    });
  });
});

describe("generateInvoice / amendInvoice", () => {
  const dispatchedOrder = (db: Db) => {
    const o = mkOrder(db);
    confirmOrder(db, o.id, { vertical: "Reseller" });
    return o;
  };
  const gen = (db: Db, orderId: string, n = "INV-1") => generateInvoice(db, orderId, { newId: randomUUID, invoiceNumber: n, now: NOW });

  it("derives the invoice from the confirmed order, line for line", () => {
    const db = setup();
    const o = dispatchedOrder(db);
    const inv = gen(db, o.id);
    expect(inv).toMatchObject({ orderId: o.id, status: "issued", currency: "ZAR", totalMinor: o.totalMinor });
    expect(inv.lines.map((l) => [l.orderLineId, l.quantity, l.unitPriceMinor, l.lineTotalMinor])).toEqual(
      o.lines.map((l) => [l.id, l.quantity, l.unitPriceMinor, l.lineTotalMinor])
    );
    expect(loadInvoice(db, inv.id)).toEqual(inv); // including line order
  });

  it("refuses a draft order, a second live invoice, and an unknown order or invoice", () => {
    const db = setup();
    const draft = mkOrder(db, { lines: lines(["WIDGET", 1, 1]) });
    expect(() => gen(db, draft.id)).toThrow(OrderStateError);
    const o = dispatchedOrder(db);
    const inv = gen(db, o.id);
    expect(() => gen(db, o.id, "INV-2")).toThrow(InvoiceAlreadyExists);
    db.update(customerInvoices).set({ status: "void" }).where(eq(customerInvoices.id, inv.id)).run();
    expect(() => gen(db, o.id, "INV-2")).not.toThrow(); // a voided invoice can be replaced
    expect(() => gen(db, randomUUID())).toThrow(OrderNotFound);
    expect(() => loadInvoice(db, randomUUID())).toThrow(InvoiceNotFound);
  });

  it("a manual price change updates the invoice and writes an audit record", () => {
    const db = setup();
    const o = dispatchedOrder(db);
    const inv = gen(db, o.id);
    const line = inv.lines.find((l) => l.orderLineId === L1)!;

    const r = amendInvoice(db, inv.id, { invoiceLineId: line.id, field: "price", newValue: 2_300, reason: "Agreed discount", amendedBy: ACTOR }, { newId: randomUUID, now: NOW });

    expect(r.amendment).toMatchObject({ invoiceId: inv.id, invoiceLineId: line.id, field: "price", oldValue: 2_500, newValue: 2_300, reason: "Agreed discount", amendedBy: ACTOR });
    expect(r.invoice.lines.find((l) => l.id === line.id)!.lineTotalMinor).toBe(23_000);
    expect(r.invoice.totalMinor).toBe(23_000 + 1_500);

    const stored = loadInvoice(db, inv.id);
    expect(stored.totalMinor).toBe(24_500);
    expect(stored.lines.find((l) => l.id === line.id)!.unitPriceMinor).toBe(2_300);
    expect(db.select().from(invoiceAmendments).all()).toEqual([expect.objectContaining({ id: r.amendment.id, oldValue: 2_500, newValue: 2_300 })]);
    expect(loadSalesOrder(db, o.id).lines.find((l) => l.id === L1)!.unitPriceMinor).toBe(2_500); // the order is not touched
  });

  it("a quantity change is audited too, and successive changes keep the full history", () => {
    const db = setup();
    const o = dispatchedOrder(db);
    const inv = gen(db, o.id);
    const line = inv.lines.find((l) => l.orderLineId === L1)!;
    const change = (field: "price" | "quantity", newValue: number) =>
      amendInvoice(db, inv.id, { invoiceLineId: line.id, field, newValue, reason: "correction", amendedBy: ACTOR }, { newId: randomUUID, now: NOW });
    change("quantity", 8);
    change("price", 2_000);
    change("quantity", 9);
    const trail = db.select().from(invoiceAmendments).all().map((a) => [a.field, a.oldValue, a.newValue]);
    expect(trail).toEqual([["quantity", 10, 8], ["price", 2_500, 2_000], ["quantity", 8, 9]]);
    expect(loadInvoice(db, inv.id).lines.find((l) => l.id === line.id)).toMatchObject({ quantity: 9, unitPriceMinor: 2_000, lineTotalMinor: 18_000 });
  });

  it("rejects bad amendments and leaves the invoice and audit log unchanged", () => {
    const db = setup();
    const o = dispatchedOrder(db);
    const inv = gen(db, o.id);
    const line = inv.lines[0]!;
    const base = { invoiceLineId: line.id, field: "price" as const, newValue: 1, reason: "r", amendedBy: ACTOR };
    const amend = (over: Partial<typeof base> & { field?: "price" | "quantity" }) =>
      () => amendInvoice(db, inv.id, { ...base, ...over }, { newId: randomUUID });
    expect(amend({ reason: "  " })).toThrow(InvalidAmendment);
    expect(amend({ newValue: line.unitPriceMinor })).toThrow(/change the value/);
    expect(amend({ newValue: 1.5 })).toThrow(/whole number/);
    expect(amend({ field: "quantity", newValue: line.quantity + 1 })).toThrow(/more than the .* ordered/);
    expect(amend({ field: "quantity", newValue: 0 })).toThrow(InvalidAmendment);
    expect(amend({ invoiceLineId: randomUUID() })).toThrow(/not on the invoice/);
    expect(amend({ amendedBy: "nobody" })).toThrow(InvalidAmendment);

    db.update(customerInvoices).set({ status: "paid" }).where(eq(customerInvoices.id, inv.id)).run();
    expect(amend({})).toThrow(/only an issued invoice/);

    expect(db.select().from(invoiceAmendments).all()).toHaveLength(0);
    expect(loadInvoice(db, inv.id).totalMinor).toBe(inv.totalMinor);
  });

  it("the audit log cannot be edited afterwards", () => {
    const db = setup();
    const o = dispatchedOrder(db);
    const inv = gen(db, o.id);
    amendInvoice(db, inv.id, { invoiceLineId: inv.lines[0]!.id, field: "price", newValue: 1, reason: "r", amendedBy: ACTOR }, { newId: randomUUID });
    expect(() => db.update(invoiceAmendments).set({ newValue: 99 }).run()).toThrow(/append-only/);
    expect(() => db.delete(invoiceAmendments).run()).toThrow(/append-only/);
  });
});

describe("Lease variant", () => {
  const leaseOrder = (db: Db, over: Record<string, unknown> = {}) => mkOrder(db, {
    hubId: "shop", customerRef: "tenant-7", lines: lines(["Rent", 1, 850_000]),
    lease: { leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: 850_000 }, ...over,
  });

  it("stores and reloads the required lease fields", () => {
    const db = setup({ stock: {} });
    const l = leaseOrder(db);
    expect(loadSalesOrder(db, l.id)).toEqual(l);
    expect(loadSalesOrder(db, l.id)).toMatchObject({ variant: "Lease", leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: 850_000 });
  });

  it("confirms (no stock) in the Real Estate vertical and bills the rent", () => {
    const db = setup({ stock: {} });
    const l = leaseOrder(db);
    const r = confirmOrder(db, l.id, { vertical: "RealEstate", now: NOW });
    expect(r.reservations).toEqual([]);
    expect(r.serviceLines).toHaveLength(1);
    const inv = generateInvoice(db, l.id, { newId: randomUUID, invoiceNumber: "RENT-JAN", now: NOW });
    expect(inv.totalMinor).toBe(850_000);
  });
});

describe("rules (pure)", () => {
  const order = () => ({ ...createSalesOrder({ id: randomUUID(), hubId: "h", customerRef: "c", currency: "ZAR", now: NOW, lines: lines(["A", 5, 100], ["B", 2, 50]) }), status: "confirmed" as const });
  const ids = () => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`; };

  it("buildDispatchRecord rejects more than is reserved even if the order allows it", () => {
    const o = order();
    const [a] = o.lines;
    expect(() => buildDispatchRecord(o, { dispatched: {}, reserved: { [a!.id]: 2 } }, { dispatchedBy: ACTOR, lines: [{ orderLineId: a!.id, quantity: 3 }] }, { id: randomUUID(), newId: ids(), now: NOW }))
      .toThrow(/exceeds the 2 reserved/);
  });

  it("isFullyDispatched and dispatchToIssues", () => {
    const o = order();
    const [a, b] = o.lines;
    expect(isFullyDispatched(o, { [a!.id]: 5, [b!.id]: 2 })).toBe(true);
    expect(isFullyDispatched(o, { [a!.id]: 5 })).toBe(false);
    const rec = buildDispatchRecord(o, { dispatched: {}, reserved: {} }, { dispatchedBy: ACTOR, lines: [{ orderLineId: a!.id, quantity: 1 }, { orderLineId: b!.id, quantity: 1 }] }, { id: randomUUID(), newId: ids(), now: NOW });
    const issues = dispatchToIssues(o, rec, { [a!.id]: "inv-A" }, { newId: ids() }); // b has no stock
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ inventoryId: "inv-A", qty: -1, kind: "issue", reason: "sale" });
  });

  it("deriveInvoice and applyAmendment are deterministic and do not mutate their input", () => {
    const o = order();
    const inv = deriveInvoice(o, { id: randomUUID(), invoiceNumber: "X", newId: ids(), now: NOW });
    const frozen = JSON.stringify(inv);
    const req = { invoiceLineId: inv.lines[0]!.id, field: "price" as const, newValue: 1, reason: "r", amendedBy: ACTOR };
    const ctx = { id: "00000000-0000-4000-8000-0000000000aa", now: NOW };
    const a = applyAmendment(inv, {}, req, ctx);
    const b = applyAmendment(inv, {}, req, ctx);
    expect(a).toEqual(b);
    expect(JSON.stringify(inv)).toBe(frozen);
    expect(() => deriveInvoice({ ...o, status: "draft" }, { id: randomUUID(), invoiceNumber: "X", newId: ids(), now: NOW })).toThrow(OrderStateError);
  });
});

describe("line order is preserved", () => {
  it("orders and invoices list lines in the order they were entered, whatever their ids sort like", () => {
    const db = setup({ stock: { A: 9, B: 9, C: 9 } });
    const ids = [randomUUID(), randomUUID(), randomUUID()].sort().reverse(); // descending: opposite of an id sort
    const o = mkOrder(db, { lines: [
      { id: ids[0]!, sku: "C", description: "C", quantity: 1, unitPriceMinor: 1 },
      { id: ids[1]!, sku: "A", description: "A", quantity: 1, unitPriceMinor: 1 },
      { id: ids[2]!, sku: "B", description: "B", quantity: 1, unitPriceMinor: 1 },
    ] });
    expect(loadSalesOrder(db, o.id).lines.map((l) => l.sku)).toEqual(["C", "A", "B"]);
    const r = confirmOrder(db, o.id, { vertical: "Reseller" });
    expect(r.reservations.map((x) => x.inventoryId)).toEqual(["inv-C", "inv-A", "inv-B"]);
    const inv = generateInvoice(db, o.id, { newId: randomUUID, invoiceNumber: "ORD-1" });
    expect(loadInvoice(db, inv.id).lines.map((l) => l.orderLineId)).toEqual(ids);
  });
});
