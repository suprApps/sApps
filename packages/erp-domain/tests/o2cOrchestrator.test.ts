// O2C orchestrator: confirm, dispatch, invoice and payment in one call
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { customerInvoices, customerPayments, inventory, salesOrders } from "../src/db/schema.js";
import {
  createSalesOrder, saveSalesOrder, runOrderToCash, OrderToCashInputSchema, OrderToCashResultSchema,
} from "../src/index.js";

const NOW = new Date("2026-12-01T10:00:00.000Z");
const RECEIVED = "2026-12-02T10:00:00.000Z";
const L1 = randomUUID();
const L2 = randomUUID();
const TOTAL = 10 * 2_500 + 3 * 500;

function setup(stock: Record<string, number> = { WIDGET: 100, GADGET: 10 }) {
  const db = createErpDb(":memory:");
  runMigrations(db);
  for (const [sku, qty] of Object.entries(stock)) {
    db.insert(inventory).values({ id: `inv-${sku}-${randomUUID()}`, hubId: "shop", sku, description: sku, qtyOnHand: qty, unit: "ea", updatedAt: "x" }).run();
  }
  return db;
}
type Db = ReturnType<typeof setup>;

function mkOrder(db: Db) {
  const order = createSalesOrder({
    id: randomUUID(), hubId: "shop", customerRef: "cust-1", currency: "ZAR", now: NOW,
    lines: [
      { id: L1, sku: "WIDGET", description: "Widget", quantity: 10, unitPriceMinor: 2_500 },
      { id: L2, sku: "GADGET", description: "Gadget", quantity: 3, unitPriceMinor: 500 },
    ],
  });
  saveSalesOrder(db, order);
  return order;
}

const input = (orderId: string, over: Record<string, unknown> = {}) => ({
  orderId, vertical: "Reseller",
  dispatch: { dispatchedBy: "did:key:z6MkActor", lines: [{ orderLineId: L1, quantity: 10 }, { orderLineId: L2, quantity: 3 }] },
  invoice: { invoiceNumber: `INV-${orderId}` },
  payment: { id: "pay-1", reference: "REF-1", currency: "ZAR", amountMinor: TOTAL, receivedAt: RECEIVED },
  ...over,
});
const run = (db: Db, i: unknown) => runOrderToCash(db, i, { now: NOW });
const status = (db: Db, id: string) => db.select().from(salesOrders).where(eq(salesOrders.id, id)).get()!.status;
const done = (r: { steps: Array<{ step: string; status: string }> }) => r.steps.map((s) => `${s.step}:${s.status}`);

describe("runOrderToCash: happy path", () => {
  it("takes a draft order to paid in one call", () => {
    const db = setup();
    const o = mkOrder(db);
    const r = run(db, input(o.id));
    expect(OrderToCashResultSchema.parse(r)).toEqual(r);
    expect(r).toMatchObject({ ok: true, orderStatus: "paid", invoiceStatus: "paid", payment: { outcome: "exact", appliedMinor: TOTAL, creditMinor: 0 } });
    expect(done(r)).toEqual(["confirm:done", "dispatch:done", "invoice:done", "payment:done"]);
    expect(status(db, o.id)).toBe("paid");
    expect(db.select().from(customerInvoices).all()).toHaveLength(1);
  });

  it("accepts an over payment and reports the credit", () => {
    const db = setup();
    const o = mkOrder(db);
    const r = run(db, input(o.id, { payment: { id: "p", reference: "R", currency: "ZAR", amountMinor: TOTAL + 100, receivedAt: RECEIVED } }));
    expect(r).toMatchObject({ ok: true, orderStatus: "paid", payment: { outcome: "over", creditMinor: 100 } });
  });
});

describe("runOrderToCash: idempotent re-run", () => {
  it("skips every step when run again and stores nothing new", () => {
    const db = setup();
    const o = mkOrder(db);
    run(db, input(o.id));
    const again = run(db, input(o.id));
    expect(again).toMatchObject({ ok: true, orderStatus: "paid", invoiceStatus: "paid" });
    expect(done(again)).toEqual(["confirm:skipped", "dispatch:skipped", "invoice:skipped", "payment:skipped"]);
    expect(db.select().from(customerInvoices).all()).toHaveLength(1);
    expect(db.select().from(customerPayments).all()).toHaveLength(1);
  });
});

describe("runOrderToCash: stops at each stage and resumes", () => {
  it("stock short: stops at confirm, order stays draft", () => {
    const db = setup({ WIDGET: 5, GADGET: 10 });
    const o = mkOrder(db);
    const r = run(db, input(o.id));
    expect(r).toMatchObject({ ok: false, failedStep: "confirm", code: "stock_short", orderStatus: "draft", steps: [] });
  });

  it("dispatch invalid: confirm stays done, then a corrected run resumes at dispatch", () => {
    const db = setup();
    const o = mkOrder(db);
    const bad = run(db, input(o.id, { dispatch: { dispatchedBy: "did:key:z6MkActor", lines: [{ orderLineId: L1, quantity: 99 }] } }));
    expect(bad).toMatchObject({ ok: false, failedStep: "dispatch", code: "invalid_dispatch", orderStatus: "confirmed" });
    expect(done(bad)).toEqual(["confirm:done"]);

    const good = run(db, input(o.id));
    expect(good).toMatchObject({ ok: true, orderStatus: "paid" });
    expect(done(good)).toEqual(["confirm:skipped", "dispatch:done", "invoice:done", "payment:done"]);
  });

  it("partial dispatch: reports dispatch_incomplete, then the rest completes it", () => {
    const db = setup();
    const o = mkOrder(db);
    const part = run(db, input(o.id, { dispatch: { dispatchedBy: "did:key:z6MkActor", lines: [{ orderLineId: L1, quantity: 4 }] } }));
    expect(part).toMatchObject({ ok: false, failedStep: "dispatch", code: "dispatch_incomplete", orderStatus: "confirmed" });
    const rest = run(db, input(o.id, { dispatch: { dispatchedBy: "did:key:z6MkActor", lines: [{ orderLineId: L1, quantity: 6 }, { orderLineId: L2, quantity: 3 }] } }));
    expect(rest).toMatchObject({ ok: true, orderStatus: "paid" });
  });

  it("invoice fails (number already used): earlier steps stay, a new number resumes", () => {
    const db = setup();
    const a = mkOrder(db);
    expect(run(db, input(a.id, { invoice: { invoiceNumber: "SAME" } })).ok).toBe(true);
    const b = mkOrder2(db);
    const bad = run(db, input(b.id, { invoice: { invoiceNumber: "SAME" }, dispatch: dispatchFor(b) }));
    expect(bad).toMatchObject({ ok: false, failedStep: "invoice", code: "invoice_failed", orderStatus: "dispatched" });
    expect(done(bad)).toEqual(["confirm:done", "dispatch:done"]);
    const good = run(db, input(b.id, { invoice: { invoiceNumber: "OTHER" }, dispatch: dispatchFor(b), payment: { id: "pay-b", reference: "RB", currency: "ZAR", amountMinor: TOTAL, receivedAt: RECEIVED } }));
    expect(good).toMatchObject({ ok: true, orderStatus: "paid" });
  });

  it("an invoice that already exists is reused, not created twice", () => {
    const db = setup();
    const o = mkOrder(db);
    run(db, input(o.id, { payment: { id: "p", reference: "R", currency: "ZAR", amountMinor: 1, receivedAt: RECEIVED } }));
    const r = run(db, input(o.id));
    expect(done(r)).toEqual(["confirm:skipped", "dispatch:skipped", "invoice:skipped", "payment:done"]);
    expect(db.select().from(customerInvoices).all()).toHaveLength(1);
  });

  it("payment short: stops, invoice stays issued, a second payment for the rest finishes", () => {
    const db = setup();
    const o = mkOrder(db);
    const short = run(db, input(o.id, { payment: { id: "p1", reference: "R1", currency: "ZAR", amountMinor: 1_000, receivedAt: RECEIVED } }));
    expect(short).toMatchObject({ ok: false, failedStep: "payment", code: "payment_short", orderStatus: "invoiced", invoiceStatus: "issued" });
    expect(done(short)).toEqual(["confirm:done", "dispatch:done", "invoice:done"]);

    const same = run(db, input(o.id, { payment: { id: "p1", reference: "R1", currency: "ZAR", amountMinor: 1_000, receivedAt: RECEIVED } }));
    expect(same).toMatchObject({ ok: false, code: "payment_duplicate" });

    const rest = run(db, input(o.id, { payment: { id: "p2", reference: "R2", currency: "ZAR", amountMinor: TOTAL - 1_000, receivedAt: RECEIVED } }));
    expect(rest).toMatchObject({ ok: true, orderStatus: "paid", invoiceStatus: "paid" });
  });

  it("payment in the wrong currency: stops with the reconcile code", () => {
    const db = setup();
    const o = mkOrder(db);
    const r = run(db, input(o.id, { payment: { id: "p", reference: "R", currency: "USD", amountMinor: TOTAL, receivedAt: RECEIVED } }));
    expect(r).toMatchObject({ ok: false, failedStep: "payment", code: "currency_mismatch" });
  });

  it("a payment id used on another invoice is reported, not thrown", () => {
    const db = setup();
    expect(run(db, input(mkOrder(db).id)).ok).toBe(true);
    const b = mkOrder2(db);
    const r = run(db, input(b.id, { dispatch: dispatchFor(b) }));
    expect(r).toMatchObject({ ok: false, failedStep: "payment", code: "payment_failed", orderStatus: "invoiced" });
  });

  it("unknown order and cancelled order are returned, not thrown", () => {
    const db = setup();
    expect(run(db, input("nope"))).toMatchObject({ ok: false, failedStep: "confirm", code: "order_not_found", steps: [] });
    const o = mkOrder(db);
    db.update(salesOrders).set({ status: "cancelled" }).where(eq(salesOrders.id, o.id)).run();
    expect(run(db, input(o.id))).toMatchObject({ ok: false, failedStep: "confirm", code: "order_state", orderStatus: "cancelled" });
  });

  it("a non-error throw is still reported", () => {
    const db = setup();
    const o = mkOrder(db);
    const r = runOrderToCash(db, input(o.id), { now: NOW, newId: () => { throw "boom"; } });
    expect(r).toMatchObject({ ok: false, failedStep: "confirm", code: "confirm_failed", errors: ["boom"] });
  });
});

function mkOrder2(db: Db) {
  const order = createSalesOrder({
    id: randomUUID(), hubId: "shop", customerRef: "cust-2", currency: "ZAR", now: NOW,
    lines: [{ id: randomUUID(), sku: "WIDGET", description: "Widget", quantity: 1, unitPriceMinor: TOTAL }],
  });
  saveSalesOrder(db, order);
  return order;
}
const dispatchFor = (o: { lines: Array<{ id: string }> }) => ({ dispatchedBy: "did:key:z6MkActor", lines: [{ orderLineId: o.lines[0]!.id, quantity: 1 }] });

describe("OrderToCashInputSchema: invalid input", () => {
  it("parses a valid input", () => {
    expect(OrderToCashInputSchema.safeParse(input("o1")).success).toBe(true);
  });

  it.each([
    ["no input", undefined],
    ["empty dispatch lines", input("o1", { dispatch: { dispatchedBy: "did:key:z6MkActor", lines: [] } })],
    ["zero quantity", input("o1", { dispatch: { dispatchedBy: "did:key:z6MkActor", lines: [{ orderLineId: L1, quantity: 0 }] } })],
    ["unknown vertical", input("o1", { vertical: "Nope" })],
    ["unknown key", input("o1", { extra: 1 })],
    ["payment with an invoice id", input("o1", { payment: { id: "p", invoiceId: randomUUID(), reference: "R", currency: "ZAR", amountMinor: 1, receivedAt: RECEIVED } })],
    ["bad currency", input("o1", { payment: { id: "p", reference: "R", currency: "rand", amountMinor: 1, receivedAt: RECEIVED } })],
  ])("returns invalid_input and writes nothing: %s", (_n, bad) => {
    const db = setup();
    const r = runOrderToCash(db, bad);
    expect(r).toMatchObject({ ok: false, failedStep: "input", code: "invalid_input", steps: [] });
    if (!r.ok) expect(r.errors.length).toBeGreaterThan(0);
    expect(db.select().from(customerInvoices).all()).toHaveLength(0);
  });
});



