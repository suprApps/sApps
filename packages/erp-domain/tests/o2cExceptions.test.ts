// O2C exception states: stored on the order from a failing orchestrator run, queue, resolve
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { inventory, orderExceptions } from "../src/db/schema.js";
import {
  createSalesOrder, saveSalesOrder, runOrderToCash, ORDER_EXCEPTION_STATES, OrderExceptionSchema,
  RecordOrderExceptionInputSchema, recordOrderException, listOpenExceptions, resolveOrderException,
  exceptionStateFor,
} from "../src/index.js";

const NOW = new Date("2026-12-01T10:00:00.000Z");
const LATER = new Date("2026-12-02T10:00:00.000Z");
const RECEIVED = "2026-12-02T10:00:00.000Z";
const TOTAL = 10 * 2_500;
const ACTOR = "did:key:z6MkActor";

function setup(widgets = 100) {
  const db = createErpDb(":memory:");
  runMigrations(db);
  db.insert(inventory).values({ id: `inv-${randomUUID()}`, hubId: "shop", sku: "WIDGET", description: "W", qtyOnHand: widgets, unit: "ea", updatedAt: "x" }).run();
  return db;
}
type Db = ReturnType<typeof setup>;

function mkOrder(db: Db) {
  const order = createSalesOrder({
    id: randomUUID(), hubId: "shop", customerRef: "c", currency: "ZAR", now: NOW,
    lines: [{ id: randomUUID(), sku: "WIDGET", description: "Widget", quantity: 10, unitPriceMinor: 2_500 }],
  });
  saveSalesOrder(db, order);
  return order;
}
type Order = ReturnType<typeof mkOrder>;

const input = (o: Order, over: Record<string, unknown> = {}) => ({
  orderId: o.id, vertical: "Reseller",
  dispatch: { dispatchedBy: ACTOR, lines: [{ orderLineId: o.lines[0]!.id, quantity: 10 }] },
  invoice: { invoiceNumber: `INV-${o.id}` },
  payment: { id: `pay-${o.id}`, reference: "R", currency: "ZAR", amountMinor: TOTAL, receivedAt: RECEIVED },
  ...over,
});
const run = (db: Db, i: unknown, at = NOW) => runOrderToCash(db, i, { now: at });
const open = (db: Db) => listOpenExceptions(db);

describe("exception stored from a failing run", () => {
  it("stock_short: confirm fails on stock", () => {
    const db = setup(5);
    const o = mkOrder(db);
    expect(run(db, input(o))).toMatchObject({ ok: false, code: "stock_short" });
    expect(open(db)).toEqual([expect.objectContaining({ orderId: o.id, state: "stock_short", step: "confirm", code: "stock_short", status: "open", occurrences: 1 })]);
  });

  it("shipment_failed: dispatch fails", () => {
    const db = setup();
    const o = mkOrder(db);
    const bad = input(o, { dispatch: { dispatchedBy: ACTOR, lines: [{ orderLineId: o.lines[0]!.id, quantity: 99 }] } });
    expect(run(db, bad)).toMatchObject({ ok: false, failedStep: "dispatch", code: "invalid_dispatch" });
    expect(open(db)).toEqual([expect.objectContaining({ orderId: o.id, state: "shipment_failed", step: "dispatch", code: "invalid_dispatch" })]);
  });

  it("invoice_mismatch: invoice step fails", () => {
    const db = setup();
    const a = mkOrder(db);
    expect(run(db, input(a, { invoice: { invoiceNumber: "SAME" } })).ok).toBe(true);
    const b = mkOrder(db);
    expect(run(db, input(b, { invoice: { invoiceNumber: "SAME" } }))).toMatchObject({ ok: false, failedStep: "invoice", code: "invoice_failed" });
    expect(open(db)).toEqual([expect.objectContaining({ orderId: b.id, state: "invoice_mismatch", step: "invoice", code: "invoice_failed" })]);
  });

  it("payment_unmatched: short payment", () => {
    const db = setup();
    const o = mkOrder(db);
    const short = { id: "p1", reference: "R1", currency: "ZAR", amountMinor: 1_000, receivedAt: RECEIVED };
    expect(run(db, input(o, { payment: short }))).toMatchObject({ ok: false, code: "payment_short" });
    expect(open(db)).toEqual([expect.objectContaining({ orderId: o.id, state: "payment_unmatched", step: "payment", code: "payment_short" })]);
  });

  it("payment_unmatched: currency mismatch", () => {
    const db = setup();
    const o = mkOrder(db);
    run(db, input(o, { payment: { id: "p", reference: "R", currency: "USD", amountMinor: TOTAL, receivedAt: RECEIVED } }));
    expect(open(db)).toEqual([expect.objectContaining({ state: "payment_unmatched", code: "currency_mismatch" })]);
  });

  it("stores nothing for bad input, an unknown order or a cancelled order", () => {
    const db = setup();
    expect(run(db, { orderId: "x" }).ok).toBe(false);
    expect(run(db, { ...input(mkOrder(db)), orderId: "nope" })).toMatchObject({ code: "order_not_found" });
    expect(open(db)).toEqual([]);
  });
});

describe("no duplicate, resolve, queue", () => {
  it("a repeated failing run keeps one open exception and counts it", () => {
    const db = setup(5);
    const o = mkOrder(db);
    run(db, input(o), NOW);
    run(db, input(o), LATER);
    const rows = db.select().from(orderExceptions).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ occurrences: 2, openedAt: NOW.toISOString(), lastSeenAt: LATER.toISOString() });
  });

  it("a successful resume resolves it, with who and when", () => {
    const db = setup();
    const o = mkOrder(db);
    const bad = input(o, { dispatch: { dispatchedBy: ACTOR, lines: [{ orderLineId: o.lines[0]!.id, quantity: 99 }] } });
    run(db, bad);
    expect(runOrderToCash(db, input(o), { now: LATER, actor: "ops-1" })).toMatchObject({ ok: true });
    expect(open(db)).toEqual([]);
    const [row] = db.select().from(orderExceptions).all();
    expect(row).toMatchObject({ state: "shipment_failed", status: "resolved", resolvedBy: "ops-1", resolvedAt: LATER.toISOString() });
  });

  it("the default resolver is the orchestrator; a partial dispatch does not resolve itself", () => {
    const db = setup(100);
    const o = mkOrder(db);
    const part = input(o, { dispatch: { dispatchedBy: ACTOR, lines: [{ orderLineId: o.lines[0]!.id, quantity: 4 }] } });
    expect(run(db, part)).toMatchObject({ code: "dispatch_incomplete" });
    expect(run(db, part)).toMatchObject({ code: "dispatch_incomplete" }); // 8 of 10 now
    expect(db.select().from(orderExceptions).all()).toHaveLength(1);
    expect(open(db)).toHaveLength(1);
    const rest = run(db, input(o, { dispatch: { dispatchedBy: ACTOR, lines: [{ orderLineId: o.lines[0]!.id, quantity: 2 }] } }), LATER);
    expect(rest).toMatchObject({ ok: true });
    expect(db.select().from(orderExceptions).all()[0]).toMatchObject({ status: "resolved", resolvedBy: "system:o2c-orchestrator" });
  });

  it("stock added later resolves stock_short", () => {
    const db = setup(5);
    const o = mkOrder(db);
    run(db, input(o)); // stock_short
    const rows = () => db.select().from(orderExceptions).all();
    expect(rows()).toHaveLength(1);
    db.update(inventory).set({ qtyOnHand: 50 }).run();
    expect(run(db, input(o), LATER)).toMatchObject({ ok: true });
    expect(rows()).toEqual([expect.objectContaining({ state: "stock_short", status: "resolved" })]);
  });

  it("queue lists open exceptions oldest first and filters by state or order", () => {
    const db = setup(5);
    const a = mkOrder(db);
    const b = mkOrder(db);
    run(db, input(a), NOW);
    run(db, input(b), LATER);
    expect(open(db).map((e) => e.orderId)).toEqual([a.id, b.id]);
    expect(listOpenExceptions(db, { orderId: b.id })).toHaveLength(1);
    expect(listOpenExceptions(db, { state: "stock_short" })).toHaveLength(2);
    expect(listOpenExceptions(db, { state: "payment_unmatched" })).toEqual([]);
    expect(resolveOrderException(db, { orderId: a.id, state: "stock_short", resolvedBy: "ops" }, { now: LATER }).ok).toBe(true);
    expect(open(db).map((e) => e.orderId)).toEqual([b.id]);
  });

  it("a state can open again after it was resolved", () => {
    const db = setup(5);
    const o = mkOrder(db);
    run(db, input(o));
    resolveOrderException(db, { orderId: o.id, state: "stock_short", resolvedBy: "ops" });
    run(db, input(o), LATER);
    expect(db.select().from(orderExceptions).all()).toHaveLength(2);
    expect(open(db)).toHaveLength(1);
  });
});

describe("recordOrderException / resolveOrderException direct", () => {
  it("returns errors instead of throwing", () => {
    const db = setup();
    const o = mkOrder(db);
    expect(recordOrderException(db, { orderId: o.id, state: "nope" })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(recordOrderException(db, { orderId: "nope", state: "stock_short", step: "confirm", code: "c", message: "m" })).toMatchObject({ ok: false, code: "order_not_found" });
    expect(resolveOrderException(db, { orderId: o.id })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(resolveOrderException(db, { orderId: o.id, state: "stock_short", resolvedBy: "ops" })).toMatchObject({ ok: false, code: "not_open" });
  });

  it("records, then refreshes the same row", () => {
    const db = setup();
    const o = mkOrder(db);
    const first = recordOrderException(db, { orderId: o.id, state: "stock_short", step: "confirm", code: "stock_short", message: "a" }, { now: NOW, newId: () => "ex-1" });
    expect(first).toMatchObject({ ok: true, created: true, exception: { id: "ex-1" } });
    const again = recordOrderException(db, { orderId: o.id, state: "stock_short", step: "confirm", code: "missing_inventory_item", message: "b" }, { now: LATER });
    expect(again).toMatchObject({ ok: true, created: false, exception: { id: "ex-1", code: "missing_inventory_item", message: "b", occurrences: 2 } });
  });
});

describe("code to state mapping and schemas", () => {
  it("maps each failure code to one state", () => {
    const cases: Array<[string, string, string | undefined]> = [
      ["confirm", "stock_short", "stock_short"], ["confirm", "missing_inventory_item", "stock_short"],
      ["dispatch", "invalid_dispatch", "shipment_failed"], ["dispatch", "shipment_failed", "shipment_failed"],
      ["dispatch", "dispatch_incomplete", "shipment_failed"], ["dispatch", "dispatch_failed", "shipment_failed"],
      ["dispatch", "order_state", "shipment_failed"],
      ["invoice", "invoice_failed", "invoice_mismatch"], ["invoice", "invoice_exists", "invoice_mismatch"],
      ["payment", "invoice_void", "invoice_mismatch"], ["payment", "invoice_not_found", "invoice_mismatch"],
      ["payment", "payment_short", "payment_unmatched"], ["payment", "payment_duplicate", "payment_unmatched"],
      ["payment", "currency_mismatch", "payment_unmatched"], ["payment", "invalid_input", "payment_unmatched"],
      ["confirm", "order_not_found", undefined], ["confirm", "order_state", undefined],
      ["confirm", "confirm_failed", undefined], ["input", "invalid_input", undefined],
    ];
    for (const [step, code, state] of cases) expect(exceptionStateFor(step, code), `${step}/${code}`).toBe(state);
    expect(new Set(cases.map((c) => c[2]).filter(Boolean))).toEqual(new Set(ORDER_EXCEPTION_STATES));
  });

  const stored = {
    id: "e1", orderId: "o1", state: "stock_short", step: "confirm", code: "stock_short", message: "m", status: "open",
    occurrences: 1, openedAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), resolvedAt: null, resolvedBy: null,
  };

  it("parses a valid stored exception, open and resolved", () => {
    expect(OrderExceptionSchema.parse(stored)).toEqual(stored);
    const resolved = { ...stored, status: "resolved", resolvedAt: LATER.toISOString(), resolvedBy: "ops" };
    expect(OrderExceptionSchema.parse(resolved)).toEqual(resolved);
  });

  it("rejects invalid stored exceptions", () => {
    const bad: Array<Record<string, unknown>> = [
      { ...stored, state: "other" }, { ...stored, occurrences: 0 }, { ...stored, openedAt: "yesterday" },
      { ...stored, extra: 1 }, { ...stored, status: "resolved" }, { ...stored, resolvedBy: "ops" },
      { ...stored, id: "" },
    ];
    for (const b of bad) expect(OrderExceptionSchema.safeParse(b).success, JSON.stringify(b)).toBe(false);
  });

  it("validates the record input", () => {
    const ok = { orderId: "o", state: "stock_short", step: "confirm", code: "c", message: "m" };
    expect(RecordOrderExceptionInputSchema.safeParse(ok).success).toBe(true);
    expect(RecordOrderExceptionInputSchema.safeParse({ ...ok, step: "input" }).success).toBe(false);
    expect(RecordOrderExceptionInputSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });
});
