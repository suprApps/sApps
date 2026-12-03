// The customer-facing sales-order view: an allowlist, shown only to the order's owner.
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { salesOrders } from "../src/db/schema.js";
import { inventory } from "../src/db/schema.js";
import { createSalesOrder } from "../src/order-to-cash/rules.js";
import {
  PublicSalesOrderViewSchema, OrderNotVisible, viewSalesOrderAsCustomer, summariseSalesOrderForCustomer, ownsOrder,
} from "../src/order-to-cash/publicView.js";
import { saveSalesOrder, confirmOrder, getOrderForCustomer, listOrdersForCustomer } from "../src/order-to-cash/service.js";
import type { AnySalesOrder } from "../src/order-to-cash/schemas.js";

const T = new Date("2026-12-01T10:00:00.000Z");
const ALICE = { customerRef: "cust-alice" };
const BOB = { customerRef: "cust-bob" };

const lines = (...spec: Array<[string, number, number]>) =>
  spec.map(([sku, quantity, unitPriceMinor]) => ({ id: randomUUID(), sku, description: `${sku} item`, quantity, unitPriceMinor }));

const order = (over: Partial<Parameters<typeof createSalesOrder>[0]> = {}, status: AnySalesOrder["status"] = "confirmed"): AnySalesOrder => ({
  ...createSalesOrder({
    id: randomUUID(), hubId: "hub-internal-7", customerRef: "cust-alice", currency: "ZAR", now: T,
    lines: lines(["BREAD", 2, 2_500], ["MILK", 1, 1_800]), ...over,
  }),
  status,
}) as AnySalesOrder;

/** Names that must never appear anywhere in what a customer receives. */
const INTERNAL = ["hubId", "customerRef", "customerDid", "unitPriceMinor", "lineTotalMinor", "totalMinor", "costOfGoods",
  "supplierMargin", "seatRoster", "billingHistory", "unitCost", "totalCost", "agentConfig", "keyRef", "actorDid", "variant"];
const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
const keysDeep = (v: unknown, seen = new Set<object>()): string[] =>
  v === null || typeof v !== "object" || seen.has(v) ? [] : (seen.add(v), Object.entries(v).flatMap(([k, x]) => [k, ...keysDeep(x, seen)]));
const leaks = (v: unknown) => keysDeep(v).filter((k) => INTERNAL.map(norm).includes(norm(k)));

describe("viewSalesOrderAsCustomer", () => {
  it("shows the customer what they ordered, what they pay, and where it stands", () => {
    const o = order();
    const view = viewSalesOrderAsCustomer(o, ALICE);
    expect(view).toEqual({
      orderId: o.id, status: "confirmed", currency: "ZAR", placedAt: T.toISOString(), updatedAt: T.toISOString(),
      lines: o.lines.map((l) => ({ id: l.id, sku: l.sku, description: l.description, quantity: l.quantity, unitPrice: l.unitPriceMinor, amount: l.lineTotalMinor })),
      total: 6_800,
    });
    expect(PublicSalesOrderViewSchema.safeParse(view).success).toBe(true);
  });

  it("contains nothing internal: not the Hub id, the customer reference, or any cost field", () => {
    const view = viewSalesOrderAsCustomer(order({ customerDid: "did:key:z6MkAlice" }), ALICE);
    expect(leaks(view)).toEqual([]);
    expect(JSON.stringify(view)).not.toMatch(/hub-internal-7|cust-alice|z6MkAlice/);
  });

  it("fields added to the stored order later are not shown", () => {
    const o = order();
    const withExtras = { ...o, internalNote: "difficult customer", costOfGoods: 1, seatRoster: [], lines: o.lines.map((l) => ({ ...l, unitCost: 9, supplierMargin: 0.4, shelf: "A3" })) } as unknown as AnySalesOrder;
    const view = viewSalesOrderAsCustomer(withExtras, ALICE);
    expect(Object.keys(view).sort()).toEqual(["currency", "lines", "orderId", "placedAt", "status", "total", "updatedAt"]);
    for (const l of view.lines) expect(Object.keys(l).sort()).toEqual(["amount", "description", "id", "quantity", "sku", "unitPrice"]);
  });

  it("a lease shows the customer their own lease terms; a standard order shows none", () => {
    const lease = order({
      lines: lines(["Rent", 1, 850_000]),
      lease: { leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: 850_000 },
    });
    const v = viewSalesOrderAsCustomer(lease, ALICE);
    expect(v.lease).toEqual({ startDate: "2027-01-01", endDate: "2027-12-31", monthlyRent: 850_000 });
    expect(leaks(v)).toEqual([]);
    expect("lease" in viewSalesOrderAsCustomer(order(), ALICE)).toBe(false);
  });

  it("does not change the order it is given", () => {
    const o = order();
    const before = JSON.stringify(o);
    viewSalesOrderAsCustomer(o, ALICE);
    expect(JSON.stringify(o)).toBe(before);
  });

  it("returns plain data that survives JSON unchanged", () => {
    const view = viewSalesOrderAsCustomer(order(), ALICE);
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
  });
});

describe("who may see an order", () => {
  it("the owner, by customer reference or by DID", () => {
    const o = order({ customerDid: "did:key:z6MkAlice" });
    expect(() => viewSalesOrderAsCustomer(o, ALICE)).not.toThrow();
    expect(() => viewSalesOrderAsCustomer(o, { did: "did:key:z6MkAlice" })).not.toThrow();
    expect(ownsOrder(o, { customerRef: "nope", did: "did:key:z6MkAlice" })).toBe(true);
  });

  it("nobody else, and the error does not say why", () => {
    const o = order({ customerDid: "did:key:z6MkAlice" });
    expect(() => viewSalesOrderAsCustomer(o, BOB)).toThrow(OrderNotVisible);
    expect(() => viewSalesOrderAsCustomer(o, { did: "did:key:z6MkBob" })).toThrow(OrderNotVisible);
    expect(() => summariseSalesOrderForCustomer(o, BOB)).toThrow(OrderNotVisible);
    expect(String(new OrderNotVisible())).not.toMatch(/alice|bob|draft|owner/i);
  });

  it("a DID alone does not match an order that has no DID", () => {
    expect(() => viewSalesOrderAsCustomer(order(), { did: "did:key:z6MkAlice" })).toThrow(OrderNotVisible);
  });

  it("a draft is the seller's working copy: hidden even from its owner", () => {
    expect(() => viewSalesOrderAsCustomer(order({}, "draft"), ALICE)).toThrow(OrderNotVisible);
    for (const status of ["confirmed", "dispatched", "invoiced", "paid", "cancelled"] as const) {
      expect(() => viewSalesOrderAsCustomer(order({}, status), ALICE), status).not.toThrow();
    }
  });

  it("an empty or missing requester is rejected, never treated as 'matches nothing'", () => {
    const o = order();
    expect(() => viewSalesOrderAsCustomer(o, {})).toThrow();
    expect(() => viewSalesOrderAsCustomer(o, { customerRef: "" })).toThrow();
    expect(() => viewSalesOrderAsCustomer(o, { did: "" })).toThrow();
  });
});

describe("reads from the database", () => {
  function setup() {
    const db = createErpDb(":memory:");
    runMigrations(db);
    db.insert(inventory).values({ id: "inv-BREAD", hubId: "hub-internal-7", sku: "BREAD", description: "BREAD", qtyOnHand: 100, unit: "ea", updatedAt: "x" }).run();
    db.insert(inventory).values({ id: "inv-MILK", hubId: "hub-internal-7", sku: "MILK", description: "MILK", qtyOnHand: 100, unit: "ea", updatedAt: "x" }).run();
    return db;
  }
  const place = (db: ReturnType<typeof setup>, who: string, at: string, confirm = true, did?: string) => {
    const o = createSalesOrder({
      id: randomUUID(), hubId: "hub-internal-7", customerRef: who, ...(did ? { customerDid: did } : {}), currency: "ZAR",
      now: new Date(at), lines: lines(["BREAD", 1, 2_500]),
    });
    saveSalesOrder(db, o);
    if (confirm) confirmOrder(db, o.id, { vertical: "Reseller", now: new Date(at) });
    return o;
  };

  it("getOrderForCustomer returns the view of the customer's own confirmed order", () => {
    const db = setup();
    const o = place(db, "cust-alice", "2026-12-01T09:00:00.000Z");
    const view = getOrderForCustomer(db, o.id, ALICE);
    expect(view).toMatchObject({ orderId: o.id, status: "confirmed", total: 2_500 });
    expect(leaks(view)).toEqual([]);
  });

  it("unknown, someone else's, and draft orders all give the same error", () => {
    const db = setup();
    const mine = place(db, "cust-alice", "2026-12-01T09:00:00.000Z");
    const draft = place(db, "cust-alice", "2026-12-01T09:30:00.000Z", false);
    const errors = [randomUUID(), mine.id, draft.id].map((id, i) => {
      try { getOrderForCustomer(db, id, i === 1 ? BOB : ALICE); } catch (e) { return e as Error; }
      return new Error("no error");
    });
    for (const e of errors) expect(e).toBeInstanceOf(OrderNotVisible);
    expect(new Set(errors.map((e) => e.message)).size).toBe(1); // indistinguishable
  });

  it("listOrdersForCustomer: own orders only, no drafts, newest first", () => {
    const db = setup();
    const a1 = place(db, "cust-alice", "2026-12-01T08:00:00.000Z");
    const a2 = place(db, "cust-alice", "2026-12-01T10:00:00.000Z");
    place(db, "cust-alice", "2026-12-01T11:00:00.000Z", false); // draft
    place(db, "cust-bob", "2026-12-01T12:00:00.000Z");
    const list = listOrdersForCustomer(db, ALICE);
    expect(list.map((s) => s.orderId)).toEqual([a2.id, a1.id]);
    expect(list[0]).toEqual({ orderId: a2.id, status: "confirmed", currency: "ZAR", placedAt: "2026-12-01T10:00:00.000Z", total: 2_500, lineCount: 1 });
    expect(leaks(list)).toEqual([]);
    expect(listOrdersForCustomer(db, { customerRef: "cust-nobody" })).toEqual([]);
  });

  it("lists by DID too, and matches either identifier", () => {
    const db = setup();
    const o = place(db, "cust-alice", "2026-12-01T08:00:00.000Z", true, "did:key:z6MkAlice");
    expect(listOrdersForCustomer(db, { did: "did:key:z6MkAlice" }).map((s) => s.orderId)).toEqual([o.id]);
    expect(listOrdersForCustomer(db, { customerRef: "someone-else", did: "did:key:z6MkAlice" }).map((s) => s.orderId)).toEqual([o.id]);
    expect(listOrdersForCustomer(db, { did: "did:key:z6MkBob" })).toEqual([]);
  });

  it("limits the list, and keeps the limit in range", () => {
    const db = setup();
    for (let i = 0; i < 5; i++) place(db, "cust-alice", `2026-12-01T0${i}:00:00.000Z`);
    expect(listOrdersForCustomer(db, ALICE, 2)).toHaveLength(2);
    expect(listOrdersForCustomer(db, ALICE, 0)).toHaveLength(5); // 0 falls back to the default, not "no rows"
    expect(listOrdersForCustomer(db, ALICE, -5)).toHaveLength(1);
    expect(listOrdersForCustomer(db, ALICE, 10_000)).toHaveLength(5);
  });

  it("an empty requester is rejected before anything is read", () => {
    const db = setup();
    place(db, "cust-alice", "2026-12-01T08:00:00.000Z");
    expect(() => listOrdersForCustomer(db, {})).toThrow();
    expect(() => listOrdersForCustomer(db, { customerRef: "" })).toThrow();
  });

  it("a customer reference that is a SQL fragment matches nothing and breaks nothing", () => {
    const db = setup();
    place(db, "cust-alice", "2026-12-01T08:00:00.000Z");
    expect(listOrdersForCustomer(db, { customerRef: "x' OR '1'='1" })).toEqual([]);
    expect(listOrdersForCustomer(db, { customerRef: "%" })).toEqual([]);
    expect(db.select().from(salesOrders).all()).toHaveLength(1);
  });
});

describe("fuzz: whatever is stored, only allowed names come out", () => {
  const ALLOWED_TOP = new Set(["orderId", "status", "currency", "placedAt", "updatedAt", "lines", "total", "lease"]);
  const ALLOWED_LINE = new Set(["id", "sku", "description", "quantity", "unitPrice", "amount"]);
  const ALLOWED_LEASE = new Set(["startDate", "endDate", "monthlyRent"]);

  const junkKey = fc.constantFrom("costOfGoods", "supplier_margin", "SeatRoster", "billingHistory", "unitCost", "keyRef", "internalNote", "hubId", "notes", "x");
  const junk = fc.dictionary(junkKey, fc.oneof(fc.string(), fc.integer(), fc.array(fc.string(), { maxLength: 2 })), { maxKeys: 4 });

  const arbitraryOrder = fc.record({
    status: fc.constantFrom("confirmed", "dispatched", "invoiced", "paid", "cancelled"),
    lease: fc.boolean(),
    qty: fc.double({ min: 0.5, max: 50, noNaN: true }),
    price: fc.integer({ min: 0, max: 1_000_000 }),
    n: fc.integer({ min: 1, max: 4 }),
    orderJunk: junk,
    lineJunk: junk,
  }).map(({ status, lease, qty, price, n, orderJunk, lineJunk }) => {
    const base = createSalesOrder({
      id: randomUUID(), hubId: "h", customerRef: "cust-alice", currency: "ZAR", now: T,
      lines: Array.from({ length: n }, (_, i) => ({ id: randomUUID(), sku: `S${i}`, description: `d${i}`, quantity: qty, unitPriceMinor: price })),
      ...(lease ? { lease: { leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: price } } : {}),
    });
    return {
      ...base, status, ...orderJunk,
      lines: base.lines.map((l) => ({ ...l, ...lineJunk })),
    } as unknown as AnySalesOrder;
  });

  it("500 random orders with junk fields: the view has only allowed names at every level", () => {
    fc.assert(
      fc.property(arbitraryOrder, (o) => {
        const v = viewSalesOrderAsCustomer(o, ALICE) as Record<string, any>;
        return (
          Object.keys(v).every((k) => ALLOWED_TOP.has(k)) &&
          v.lines.every((l: Record<string, unknown>) => Object.keys(l).every((k) => ALLOWED_LINE.has(k))) &&
          (v.lease === undefined || Object.keys(v.lease).every((k) => ALLOWED_LEASE.has(k))) &&
          leaks(v).length === 0
        );
      }),
      { numRuns: 500 }
    );
  });

  it("no random order is ever shown to a different customer", () => {
    fc.assert(fc.property(arbitraryOrder, (o) => {
      try { viewSalesOrderAsCustomer(o, BOB); return false; } catch (e) { return e instanceof OrderNotVisible; }
    }), { numRuns: 500 });
  });
});
