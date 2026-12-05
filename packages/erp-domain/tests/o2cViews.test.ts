// TASK-UI-023 (domain side): sales order and lease list, order detail, invoice with amendment history.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { inventory } from "../src/db/schema.js";
import { createSalesOrder } from "../src/order-to-cash/rules.js";
import { amendInvoice, confirmOrder, dispatchOrder, generateInvoice, saveSalesOrder } from "../src/order-to-cash/service.js";
import { getCustomerInvoiceView, getSalesOrderView, listSalesOrders, SalesOrderFilterSchema, SalesOrderSummarySchema } from "../src/order-to-cash/views.js";

const CLERK = "did:key:z6MkClerkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const BUYER = "did:key:z6MkBuyerBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

function setup() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  db.insert(inventory).values({ id: "inv-CHAIR", hubId: "mill", sku: "CHAIR", description: "Chair", qtyOnHand: 50, unit: "ea", updatedAt: "x" }).run();
  return db;
}
type Db = ReturnType<typeof setup>;

function order(db: Db, at: string, opts: { lease?: boolean; customerDid?: string } = {}) {
  const lineId = randomUUID();
  const o = createSalesOrder({
    id: randomUUID(), hubId: "mill", customerRef: opts.lease ? "Tenant 4B" : "Cafe Rosa", currency: "ZAR", now: new Date(at),
    ...(opts.customerDid ? { customerDid: opts.customerDid } : {}),
    lines: opts.lease
      ? [{ id: lineId, sku: "UNIT-4B", description: "Flat 4B", quantity: 12, unitPriceMinor: 850_000 }]
      : [{ id: lineId, sku: "CHAIR", description: "Chair", quantity: 10, unitPriceMinor: 12_000 }],
    ...(opts.lease ? { lease: { leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: 850_000 } } : {}),
  });
  saveSalesOrder(db, o);
  return { id: o.id, lineId };
}

describe("listSalesOrders", () => {
  it("newest first, lease terms on leases only, filters by status and variant", () => {
    const db = setup();
    const a = order(db, "2026-11-01T00:00:00.000Z", { customerDid: BUYER });
    const b = order(db, "2026-11-02T00:00:00.000Z", { lease: true });
    confirmOrder(db, a.id, { vertical: "Manufacturer" });

    const list = listSalesOrders(db);
    expect(list.map((o) => o.orderId)).toEqual([b.id, a.id]);
    expect(list[0]).toMatchObject({ variant: "Lease", customerRef: "Tenant 4B", lease: { leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: 850_000 }, status: "draft" });
    expect(list[1]).toMatchObject({ variant: "Standard", lease: null, status: "confirmed", totalMinor: 120_000, lineCount: 1, customerDid: BUYER });
    for (const o of list) expect(() => SalesOrderSummarySchema.parse(o)).not.toThrow();
    expect(listSalesOrders(db, { variant: "Lease" }).map((o) => o.orderId)).toEqual([b.id]);
    expect(listSalesOrders(db, { status: "confirmed" }).map((o) => o.orderId)).toEqual([a.id]);
    expect(listSalesOrders(db, { limit: 1 })).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain("\"mill\"");
  });

  it("the filter is strict", () => {
    for (const bad of [{ status: "lost" }, { variant: "Rental" }, { limit: 0 }, { other: 1 }]) expect(SalesOrderFilterSchema.safeParse(bad).success).toBe(false);
  });
});

describe("getSalesOrderView and getCustomerInvoiceView", () => {
  function invoiced() {
    const db = setup();
    const o = order(db, "2026-11-01T00:00:00.000Z");
    confirmOrder(db, o.id, { vertical: "Manufacturer" });
    dispatchOrder(db, o.id, { lines: [{ orderLineId: o.lineId, quantity: 4 }], dispatchedBy: CLERK }, { newId: randomUUID, now: new Date("2026-11-03T00:00:00.000Z") });
    const inv = generateInvoice(db, o.id, { newId: randomUUID, invoiceNumber: "SI-001", now: new Date("2026-11-04T00:00:00.000Z") });
    const line = inv.lines[0]!.id;
    amendInvoice(db, inv.id, { invoiceLineId: line, field: "price", newValue: 11_000, reason: "Loyalty discount", amendedBy: CLERK }, { newId: randomUUID, now: new Date("2026-11-05T00:00:00.000Z") });
    amendInvoice(db, inv.id, { invoiceLineId: line, field: "quantity", newValue: 8, reason: "Two chairs returned", amendedBy: BUYER }, { newId: randomUUID, now: new Date("2026-11-06T00:00:00.000Z") });
    return { db, o, inv };
  }

  it("order detail: lines with dispatched amounts, dispatches, invoices with amendment counts; no actor DIDs", () => {
    const { db, o, inv } = invoiced();
    const view = getSalesOrderView(db, o.id)!;
    expect(view.lines).toEqual([expect.objectContaining({ lineId: o.lineId, sku: "CHAIR", quantity: 10, dispatched: 4, lineTotalMinor: 120_000 })]);
    expect(view.dispatches).toEqual([{ dispatchId: expect.any(String), dispatchedAt: "2026-11-03T00:00:00.000Z", shipmentId: null, lines: [{ lineId: o.lineId, sku: "CHAIR", quantity: 4 }] }]);
    expect(view.invoices).toEqual([{ invoiceId: inv.id, invoiceNumber: "SI-001", status: "issued", totalMinor: 88_000, issuedAt: "2026-11-04T00:00:00.000Z", dueAt: null, amendmentCount: 2 }]);
    expect(JSON.stringify(view)).not.toContain(CLERK);
  });

  it("invoice detail: amendments oldest first, with the roster name, never the DID", () => {
    const { db, o, inv } = invoiced();
    const names = new Map([[CLERK, "Thandi"]]);
    const view = getCustomerInvoiceView(db, inv.id, { nameOf: (d) => names.get(d) ?? null })!;
    expect(view).toMatchObject({ invoiceNumber: "SI-001", orderId: o.id, orderVariant: "Standard", customerRef: "Cafe Rosa", currency: "ZAR", totalMinor: 88_000 });
    expect(view.lines).toEqual([expect.objectContaining({ sku: "CHAIR", description: "Chair", quantity: 8, unitPriceMinor: 11_000, lineTotalMinor: 88_000 })]);
    expect(view.amendments.map((a) => [a.field, a.oldValue, a.newValue, a.reason, a.amendedBy, a.sku])).toEqual([
      ["price", 12_000, 11_000, "Loyalty discount", "Thandi", "CHAIR"],
      ["quantity", 10, 8, "Two chairs returned", "Unknown user", "CHAIR"],
    ]);
    const text = JSON.stringify(view);
    expect(text).not.toContain(CLERK);
    expect(text).not.toContain(BUYER);
    expect(getCustomerInvoiceView(db, inv.id)!.amendments[0]!.amendedBy).toBe("Unknown user");
  });

  it("a lease: terms on the order; an order with nothing done yet has empty lists", () => {
    const db = setup();
    const l = order(db, "2026-11-01T00:00:00.000Z", { lease: true });
    expect(getSalesOrderView(db, l.id)).toMatchObject({ variant: "Lease", lease: { monthlyRentZAR: 850_000 }, dispatches: [], invoices: [] });
  });

  it("null for unknown or malformed ids", () => {
    const db = setup();
    expect(getSalesOrderView(db, randomUUID())).toBeNull();
    expect(getSalesOrderView(db, "1; DROP TABLE x")).toBeNull();
    expect(getCustomerInvoiceView(db, randomUUID())).toBeNull();
    expect(getCustomerInvoiceView(db, "nope")).toBeNull();
  });
});
