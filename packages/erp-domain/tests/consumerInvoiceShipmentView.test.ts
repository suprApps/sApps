// The customer-facing invoice and shipment-status views: allowlists, owner only.
import { describe, it, expect, vi } from "vitest";
import fc from "fast-check";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { customerInvoices, inventory, salesOrders } from "../src/db/schema.js";
import { eq } from "drizzle-orm";
import { createSalesOrder } from "../src/order-to-cash/rules.js";
import {
  InvoiceNotVisible, OrderNotVisible, viewInvoiceAsCustomer, viewShipmentStatusAsCustomer,
  PublicInvoiceViewSchema, PublicShipmentStatusViewSchema, type DispatchFacts,
} from "../src/order-to-cash/publicView.js";
import {
  saveSalesOrder, confirmOrder, dispatchOrder, generateInvoice, amendInvoice, loadInvoice,
  getInvoiceForCustomer, listInvoicesForCustomer, getShipmentStatusForCustomer,
} from "../src/order-to-cash/service.js";
import type { AnySalesOrder } from "../src/order-to-cash/schemas.js";
import type { B2BCommandBus } from "../src/procure-to-pay/service.js";
import { reportShipmentEvent } from "../src/supply-chain/tracking.js";
import { makeIdentity } from "./helpers/custody.js";

const NOW = new Date("2026-12-01T10:00:00.000Z");
const LATER = new Date("2026-12-01T12:00:00.000Z");
const ALICE = { customerRef: "cust-alice" };
const BOB = { customerRef: "cust-bob" };
const SELLER = makeIdentity();
const CUSTOMER = makeIdentity();
const ACTOR = "did:key:z6MkInternalActor";
const L1 = randomUUID();
const L2 = randomUUID();

const INTERNAL = ["hubId", "customerRef", "customerDid", "unitPriceMinor", "lineTotalMinor", "totalMinor", "amendedBy", "reason",
  "oldValue", "newValue", "dispatchedBy", "lotId", "shipmentId", "fromHub", "toHub", "signature", "location", "transactionId",
  "orderLineId", "inventoryId", "costOfGoods", "variant"];
const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
const keysDeep = (v: unknown, seen = new Set<object>()): string[] =>
  v === null || typeof v !== "object" || seen.has(v) ? [] : (seen.add(v), Object.entries(v).flatMap(([k, x]) => [k, ...keysDeep(x, seen)]));
const leaks = (v: unknown) => keysDeep(v).filter((k) => INTERNAL.map(norm).includes(norm(k)));

function setup() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  for (const [sku, qty] of [["WIDGET", 100], ["GADGET", 10]] as const) {
    db.insert(inventory).values({ id: `inv-${sku}`, hubId: "shop", sku, description: sku, qtyOnHand: qty, unit: "ea", updatedAt: "x" }).run();
  }
  return db;
}
type Db = ReturnType<typeof setup>;

function placeOrder(db: Db, over: Partial<Parameters<typeof createSalesOrder>[0]> = {}) {
  const a = randomUUID(), b = randomUUID();
  const o = createSalesOrder({
    id: randomUUID(), hubId: "shop", customerRef: "cust-alice", currency: "ZAR", now: NOW,
    lines: [
      { id: a, sku: "WIDGET", description: "Widget", quantity: 10, unitPriceMinor: 2_500 },
      { id: b, sku: "GADGET", description: "Gadget", quantity: 3, unitPriceMinor: 500 },
    ],
    ...over,
  });
  saveSalesOrder(db, o);
  confirmOrder(db, o.id, { vertical: "Reseller", now: NOW });
  return { o, a, b };
}

const emit = vi.fn();
const shipping = () => ({
  bus: { emit } as B2BCommandBus, myDid: SELLER.did, vertical: "Reseller" as const, sign: SELLER.sign, newId: randomUUID, now: () => LATER,
});
const invoiceFor = (db: Db, orderId: string, number = "INV-1") => generateInvoice(db, orderId, { newId: randomUUID, invoiceNumber: number, now: NOW });

describe("invoice view", () => {
  it("shows exactly what the customer is billed", () => {
    const db = setup();
    const { o } = placeOrder(db);
    const inv = invoiceFor(db, o.id);
    const view = getInvoiceForCustomer(db, inv.id, ALICE);
    expect(view).toEqual({
      invoiceId: inv.id, orderId: o.id, invoiceNumber: "INV-1", status: "issued", currency: "ZAR", issuedAt: NOW.toISOString(),
      lines: inv.lines.map((l, i) => ({
        id: l.id, sku: o.lines[i]!.sku, description: o.lines[i]!.description, quantity: l.quantity, unitPrice: l.unitPriceMinor, amount: l.lineTotalMinor,
      })),
      total: 26_500,
    });
    expect(PublicInvoiceViewSchema.safeParse(view).success).toBe(true);
    expect(leaks(view)).toEqual([]);
  });

  it("shows the due date when there is one", () => {
    const db = setup();
    const { o } = placeOrder(db);
    const inv = generateInvoice(db, o.id, { newId: randomUUID, invoiceNumber: "INV-D", now: NOW, dueAt: "2026-12-31T00:00:00.000Z" });
    expect(getInvoiceForCustomer(db, inv.id, ALICE).dueAt).toBe("2026-12-31T00:00:00.000Z");
  });

  it("an amended invoice shows the new figures and no trace of the amendment", () => {
    const db = setup();
    const { o } = placeOrder(db);
    const inv = invoiceFor(db, o.id);
    amendInvoice(db, inv.id, { invoiceLineId: inv.lines[0]!.id, field: "price", newValue: 2_000, reason: "goodwill: customer complained", amendedBy: ACTOR }, { newId: randomUUID, now: LATER });
    const view = getInvoiceForCustomer(db, inv.id, ALICE);
    expect(view.lines[0]).toMatchObject({ unitPrice: 2_000, amount: 20_000 });
    expect(view.total).toBe(21_500);
    expect(JSON.stringify(view)).not.toMatch(/goodwill|complained|z6MkInternalActor|2500/);
    expect(leaks(view)).toEqual([]);
  });

  it("a paid invoice is shown as paid", () => {
    const db = setup();
    const { o } = placeOrder(db);
    const inv = invoiceFor(db, o.id);
    db.update(customerInvoices).set({ status: "paid" }).where(eq(customerInvoices.id, inv.id)).run();
    expect(getInvoiceForCustomer(db, inv.id, ALICE).status).toBe("paid");
  });

  it("unknown, someone else's and void invoices give the same error", () => {
    const db = setup();
    const { o } = placeOrder(db);
    const inv = invoiceFor(db, o.id);
    const { o: o2 } = placeOrder(db);
    const voided = invoiceFor(db, o2.id, "INV-2");
    db.update(customerInvoices).set({ status: "void" }).where(eq(customerInvoices.id, voided.id)).run();

    const tries: Array<[string, typeof ALICE]> = [[randomUUID(), ALICE], [inv.id, BOB], [voided.id, ALICE]];
    const errors = tries.map(([id, who]) => {
      try { getInvoiceForCustomer(db, id, who); } catch (e) { return e as Error; }
      return new Error("no error");
    });
    for (const e of errors) expect(e).toBeInstanceOf(InvoiceNotVisible);
    expect(new Set(errors.map((e) => e.message)).size).toBe(1);
  });

  it("an invoice whose order is back in draft is hidden", () => {
    const db = setup();
    const { o } = placeOrder(db);
    const inv = invoiceFor(db, o.id);
    db.update(salesOrders).set({ status: "draft" }).where(eq(salesOrders.id, o.id)).run();
    expect(() => getInvoiceForCustomer(db, inv.id, ALICE)).toThrow(InvoiceNotVisible);
  });
  it("an empty requester is rejected", () => {
    const db = setup();
    const { o } = placeOrder(db);
    const inv = invoiceFor(db, o.id);
    expect(() => getInvoiceForCustomer(db, inv.id, {})).toThrow();
  });

  it("refuses an invoice that belongs to a different order than the one given", () => {
    const db = setup();
    const { o } = placeOrder(db);
    const { o: other } = placeOrder(db);
    const inv = loadInvoice(db, invoiceFor(db, o.id).id);
    expect(() => viewInvoiceAsCustomer(inv, { ...other, status: "confirmed" } as AnySalesOrder, ALICE)).toThrow(InvoiceNotVisible);
  });

  it("listing: own invoices on that order, oldest first, no void ones", () => {
    const db = setup();
    const { o } = placeOrder(db);
    const first = invoiceFor(db, o.id, "INV-A");
    db.update(customerInvoices).set({ status: "void" }).where(eq(customerInvoices.id, first.id)).run();
    const second = generateInvoice(db, o.id, { newId: randomUUID, invoiceNumber: "INV-B", now: LATER });
    const list = listInvoicesForCustomer(db, o.id, ALICE);
    expect(list.map((i) => i.invoiceId)).toEqual([second.id]);
    expect(leaks(list)).toEqual([]);
    expect(() => listInvoicesForCustomer(db, o.id, BOB)).toThrow(OrderNotVisible);
    expect(() => listInvoicesForCustomer(db, randomUUID(), ALICE)).toThrow(OrderNotVisible);
  });
});

describe("shipment status view", () => {
  const dispatch = (db: Db, o: { id: string }, lineId: string, quantity: number, track = false, when = NOW) =>
    dispatchOrder(db, o.id, { dispatchedBy: ACTOR, lines: [{ orderLineId: lineId, quantity }] }, { newId: randomUUID, now: when, ...(track ? { shipping: shipping() } : {}) });

  it("before anything is sent: nothing shipped, everything outstanding", () => {
    const db = setup();
    const { o } = placeOrder(db);
    const v = getShipmentStatusForCustomer(db, o.id, ALICE);
    expect(v).toEqual({
      orderId: o.id, shipments: [],
      notYetSent: [{ sku: "WIDGET", description: "Widget", quantity: 10 }, { sku: "GADGET", description: "Gadget", quantity: 3 }],
    });
    expect(PublicShipmentStatusViewSchema.safeParse(v).success).toBe(true);
  });

  it("a partial dispatch lists what went and what is still to come", () => {
    const db = setup();
    const { o, a } = placeOrder(db);
    const r = dispatch(db, o, a, 4);
    const v = getShipmentStatusForCustomer(db, o.id, ALICE);
    expect(v.shipments).toEqual([{
      dispatchId: r.record.id, dispatchedAt: NOW.toISOString(), status: "dispatched",
      items: [{ sku: "WIDGET", description: "Widget", quantity: 4 }], timeline: [],
    }]);
    expect(v.notYetSent).toEqual([{ sku: "WIDGET", description: "Widget", quantity: 6 }, { sku: "GADGET", description: "Gadget", quantity: 3 }]);
    expect(leaks(v)).toEqual([]);
    expect(JSON.stringify(v)).not.toContain(ACTOR);
  });

  it("everything dispatched: nothing outstanding, shipments in dispatch order", () => {
    const db = setup();
    const { o, a, b } = placeOrder(db);
    const r1 = dispatch(db, o, a, 10, false, NOW);
    const r2 = dispatch(db, o, b, 3, false, LATER);
    const v = getShipmentStatusForCustomer(db, o.id, ALICE);
    expect(v.shipments.map((s) => s.dispatchId)).toEqual([r1.record.id, r2.record.id]);
    expect(v.notYetSent).toEqual([]);
  });

  it("a tracked shipment shows a status-and-time timeline, with no places or parties", () => {
    const db = setup();
    const { o, a } = placeOrder(db, { customerDid: CUSTOMER.did });
    const r = dispatch(db, o, a, 10, true);
    const shipmentId = r.record.shipmentId!;
    reportShipmentEvent(db, shipmentId, "in_transit", { toHub: CUSTOMER.did, location: "Depot 9, N1 toll plaza" }, shipping());
    let v = getShipmentStatusForCustomer(db, o.id, ALICE);
    expect(v.shipments[0]!.status).toBe("in_transit");
    expect(v.shipments[0]!.timeline.map((t) => t.status)).toEqual(["dispatched", "in_transit"]);

    reportShipmentEvent(db, shipmentId, "exception", { toHub: CUSTOMER.did, location: "Roadblock", notes: "driver name Sipho" }, shipping());
    v = getShipmentStatusForCustomer(db, o.id, ALICE);
    expect(v.shipments[0]!.status).toBe("delayed");
    expect(Object.keys(v.shipments[0]!.timeline[0]!).sort()).toEqual(["at", "status"]);
    expect(leaks(v)).toEqual([]);
    const text = JSON.stringify(v);
    for (const secret of [CUSTOMER.did, SELLER.did, "Depot 9", "Roadblock", "Sipho", shipmentId]) expect(text).not.toContain(secret);
  });

  it("someone else's, unknown and draft orders give the same error", () => {
    const db = setup();
    const { o } = placeOrder(db);
    const draft = createSalesOrder({ id: randomUUID(), hubId: "shop", customerRef: "cust-alice", currency: "ZAR", now: NOW, lines: [{ id: randomUUID(), sku: "WIDGET", description: "W", quantity: 1, unitPriceMinor: 100 }] });
    saveSalesOrder(db, draft);
    const tries: Array<[string, typeof ALICE]> = [[o.id, BOB], [randomUUID(), ALICE], [draft.id, ALICE]];
    const errors = tries.map(([id, who]) => {
      try { getShipmentStatusForCustomer(db, id, who); } catch (e) { return e as Error; }
      return new Error("no error");
    });
    for (const e of errors) expect(e).toBeInstanceOf(OrderNotVisible);
    expect(new Set(errors.map((e) => e.message)).size).toBe(1);
  });
});

describe("viewShipmentStatusAsCustomer: status mapping", () => {
  const order = createSalesOrder({
    id: randomUUID(), hubId: "h", customerRef: "cust-alice", currency: "ZAR", now: NOW,
    lines: [{ id: L1, sku: "A", description: "A item", quantity: 2, unitPriceMinor: 10 }],
  });
  const confirmed = { ...order, status: "confirmed" } as AnySalesOrder;
  const facts = (shipmentId?: string): DispatchFacts => ({
    id: randomUUID(), dispatchedAt: NOW.toISOString(), ...(shipmentId ? { shipmentId } : {}), lines: [{ orderLineId: L1, quantity: 2 }],
  });

  it("received means delivered, exception means delayed", () => {
    const f = facts("s1");
    const v = viewShipmentStatusAsCustomer(confirmed, [f], {
      s1: [
        { eventKind: "dispatched", occurredAt: "2026-12-01T10:00:00.000Z" },
        { eventKind: "in_transit", occurredAt: "2026-12-01T11:00:00.000Z" },
        { eventKind: "exception", occurredAt: "2026-12-01T12:00:00.000Z" },
        { eventKind: "received", occurredAt: "2026-12-01T13:00:00.000Z" },
      ],
    }, ALICE);
    expect(v.shipments[0]!.timeline.map((t) => t.status)).toEqual(["dispatched", "in_transit", "delayed", "delivered"]);
    expect(v.shipments[0]!.status).toBe("delivered");
  });

  it("an unknown event kind is shown as plain 'dispatched', never passed through", () => {
    const v = viewShipmentStatusAsCustomer(confirmed, [facts("s1")], { s1: [{ eventKind: "stolen_by_pirates", occurredAt: NOW.toISOString() }] }, ALICE);
    expect(v.shipments[0]!.timeline[0]!.status).toBe("dispatched");
  });

  it("refuses a dispatch for a line that is not on the order", () => {
    const bad: DispatchFacts = { id: randomUUID(), dispatchedAt: NOW.toISOString(), lines: [{ orderLineId: randomUUID(), quantity: 1 }] };
    expect(() => viewShipmentStatusAsCustomer(confirmed, [bad], {}, ALICE)).toThrow();
  });

  it("refuses an invoice line that is not on the order", () => {
    const inv = {
      id: randomUUID(), orderId: order.id, invoiceNumber: "X", status: "issued" as const, currency: "ZAR", issuedAt: NOW.toISOString(), totalMinor: 1,
      lines: [{ id: randomUUID(), orderLineId: randomUUID(), quantity: 1, unitPriceMinor: 1, lineTotalMinor: 1 }],
    };
    expect(() => viewInvoiceAsCustomer(inv, confirmed, ALICE)).toThrow(/not on order/);
  });
});

describe("fuzz: only allowed names come out", () => {
  const TOP_INV = new Set(["invoiceId", "orderId", "invoiceNumber", "status", "currency", "issuedAt", "dueAt", "lines", "total"]);
  const LINE_INV = new Set(["id", "sku", "description", "quantity", "unitPrice", "amount"]);
  const junk = fc.dictionary(fc.constantFrom("amendedBy", "reason", "costOfGoods", "hubId", "internalNote", "x"), fc.string(), { maxKeys: 4 });

  it("500 random invoices with junk fields", () => {
    fc.assert(fc.property(
      fc.record({ n: fc.integer({ min: 1, max: 4 }), qty: fc.integer({ min: 1, max: 50 }), price: fc.integer({ min: 0, max: 100_000 }), top: junk, line: junk }),
      ({ n, qty, price, top, line }) => {
        const o = createSalesOrder({
          id: randomUUID(), hubId: "h", customerRef: "cust-alice", currency: "ZAR", now: NOW,
          lines: Array.from({ length: n }, (_, i) => ({ id: randomUUID(), sku: `S${i}`, description: `d${i}`, quantity: qty, unitPriceMinor: price })),
        });
        const order = { ...o, status: "confirmed" } as AnySalesOrder;
        const inv = {
          ...top, id: randomUUID(), orderId: o.id, invoiceNumber: "N", status: "issued" as const, currency: "ZAR", issuedAt: NOW.toISOString(), totalMinor: qty * price * n,
          lines: o.lines.map((l) => ({ ...line, id: randomUUID(), orderLineId: l.id, quantity: qty, unitPriceMinor: price, lineTotalMinor: qty * price })),
        };
        const v = viewInvoiceAsCustomer(inv, order, ALICE) as Record<string, any>;
        return Object.keys(v).every((k) => TOP_INV.has(k)) &&
          v.lines.every((l: Record<string, unknown>) => Object.keys(l).every((k) => LINE_INV.has(k))) && leaks(v).length === 0;
      }
    ), { numRuns: 500 });
  });

  it("shipment view: only allowed names, whatever extra fields the facts carry", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 3 }), junk, (k, extra) => {
      const o = createSalesOrder({ id: randomUUID(), hubId: "h", customerRef: "cust-alice", currency: "ZAR", now: NOW, lines: [{ id: L2, sku: "A", description: "A", quantity: 5, unitPriceMinor: 1 }] });
      const order = { ...o, status: "confirmed" } as AnySalesOrder;
      const ds = Array.from({ length: k }, (_, i) => ({ ...extra, id: randomUUID(), dispatchedAt: `2026-12-01T0${i}:00:00.000Z`, dispatchedBy: ACTOR, shipmentId: `s${i}`, lines: [{ orderLineId: L2, quantity: 1, lotId: "lot-9" }] }));
      const tl = Object.fromEntries(ds.map((d) => [d.shipmentId, [{ eventKind: "in_transit", occurredAt: NOW.toISOString(), location: "secret", toHub: "did:x" }]]));
      const v = viewShipmentStatusAsCustomer(order, ds as DispatchFacts[], tl, ALICE);
      return leaks(v).length === 0 && !JSON.stringify(v).match(/secret|did:x|lot-9|InternalActor/);
    }), { numRuns: 200 });
  });
});
