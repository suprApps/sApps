// O2C payment and reconciliation: schemas, the matching rule, and the status writes.
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { customerInvoices, customerPayments, inventory, salesOrders } from "../src/db/schema.js";
import {
  PaymentSchema, ReconciliationResultSchema, reconcilePayment, paymentToleranceMinor,
  PAYMENT_TOLERANCE_MINOR, DEFAULT_PAYMENT_TOLERANCE_MINOR, recordPayment,
  createSalesOrder, saveSalesOrder, confirmOrder, dispatchOrder, generateInvoice,
} from "../src/index.js";

const NOW = new Date("2026-12-01T10:00:00.000Z");
const RECEIVED = "2026-12-02T10:00:00.000Z";
const INV = randomUUID();

const pay = (over: Record<string, unknown> = {}) => ({
  id: "pay-1", invoiceId: INV, reference: "REF-1", currency: "ZAR", amountMinor: 10_000, receivedAt: RECEIVED, ...over,
});
const invoice = (over: Record<string, unknown> = {}) => ({ id: INV, currency: "ZAR", status: "issued", totalMinor: 10_000, ...over });
const rec = (input: Record<string, unknown>) => {
  const r = reconcilePayment(input);
  if (!r.ok) throw new Error(`expected ok: ${r.errors.join(",")}`);
  return r.result;
};

describe("PaymentSchema", () => {
  it("parses a valid payment", () => {
    expect(PaymentSchema.safeParse(pay()).success).toBe(true);
  });
  it("rejects bad money, currency, time, ids and extra keys", () => {
    for (const bad of [
      pay({ amountMinor: 10.5 }), pay({ amountMinor: 0 }), pay({ amountMinor: -5 }), pay({ currency: "zar" }),
      pay({ receivedAt: "yesterday" }), pay({ invoiceId: "nope" }), pay({ reference: "" }), { ...pay(), extra: 1 },
    ]) expect(PaymentSchema.safeParse(bad).success).toBe(false);
  });
});

describe("ReconciliationResultSchema", () => {
  const valid = {
    paymentId: "pay-1", invoiceId: INV, reference: "REF-1", outcome: "exact", currency: "ZAR", receivedAt: RECEIVED,
    invoiceTotalMinor: 10_000, appliedMinor: 10_000, creditMinor: 0, balanceMinor: 0, invoiceStatus: "paid",
  };
  it("parses a valid result", () => {
    expect(ReconciliationResultSchema.safeParse(valid).success).toBe(true);
  });
  it("rejects an unknown outcome, a fractional amount and a missing field", () => {
    const { balanceMinor: _b, ...missing } = valid;
    for (const bad of [{ ...valid, outcome: "maybe" }, { ...valid, appliedMinor: 1.5 }, missing, { ...valid, invoiceStatus: "open" }]) {
      expect(ReconciliationResultSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("reconcilePayment", () => {
  it("exact: the amount equals the balance, so the invoice is paid", () => {
    expect(rec({ payment: pay(), invoice: invoice() })).toMatchObject({
      outcome: "exact", appliedMinor: 10_000, creditMinor: 0, balanceMinor: 0, invoiceStatus: "paid",
    });
  });

  it("short: part payment leaves the invoice issued with the balance", () => {
    expect(rec({ payment: pay({ amountMinor: 4_000 }), invoice: invoice() })).toMatchObject({
      outcome: "short", appliedMinor: 4_000, creditMinor: 0, balanceMinor: 6_000, invoiceStatus: "issued",
    });
  });

  it("a second part payment that clears the balance is exact", () => {
    const first = { ...pay({ amountMinor: 4_000 }), appliedMinor: 4_000 };
    expect(rec({ payment: pay({ id: "pay-2", reference: "REF-2", amountMinor: 6_000 }), invoice: invoice(), priorPayments: [first] }))
      .toMatchObject({ outcome: "exact", balanceMinor: 0, invoiceStatus: "paid" });
  });

  it("over: the invoice is paid and the excess is credit", () => {
    expect(rec({ payment: pay({ amountMinor: 12_500 }), invoice: invoice() })).toMatchObject({
      outcome: "over", appliedMinor: 10_000, creditMinor: 2_500, balanceMinor: 0, invoiceStatus: "paid",
    });
  });

  it("a payment on an already settled invoice is all credit", () => {
    const first = { ...pay(), appliedMinor: 10_000 };
    expect(rec({ payment: pay({ id: "pay-9", reference: "REF-9", amountMinor: 700 }), invoice: invoice({ status: "paid" }), priorPayments: [first] }))
      .toMatchObject({ outcome: "over", appliedMinor: 0, creditMinor: 700, invoiceStatus: "paid" });
  });

  it("duplicate: the same payment id, or the same reference and amount, applies nothing", () => {
    const first = { ...pay({ amountMinor: 4_000 }), appliedMinor: 4_000 };
    for (const again of [pay({ amountMinor: 4_000 }), pay({ id: "pay-other", amountMinor: 4_000 }), pay({ id: "pay-3", amountMinor: 999 })]) {
      const r = rec({ payment: again, invoice: invoice(), priorPayments: [first] });
      const same = again.id === "pay-1" || again.amountMinor === 4_000;
      expect(r.outcome === "duplicate").toBe(same);
      if (same) expect(r).toMatchObject({ appliedMinor: 0, creditMinor: 0, balanceMinor: 6_000, invoiceStatus: "issued" });
    }
  });

  it("tolerance: a gap inside the per-currency tolerance still counts as exact", () => {
    expect(paymentToleranceMinor("ZAR")).toBe(0);
    expect(paymentToleranceMinor("JPY")).toBe(DEFAULT_PAYMENT_TOLERANCE_MINOR);
    expect(PAYMENT_TOLERANCE_MINOR["USD"]).toBe(0);
    expect(rec({ payment: pay({ amountMinor: 9_995 }), invoice: invoice(), toleranceMinor: 5 }).outcome).toBe("exact");
    expect(rec({ payment: pay({ amountMinor: 10_005 }), invoice: invoice(), toleranceMinor: 5 })).toMatchObject({ outcome: "exact", creditMinor: 0 });
    expect(rec({ payment: pay({ amountMinor: 9_994 }), invoice: invoice(), toleranceMinor: 5 }).outcome).toBe("short");
    expect(rec({ payment: pay({ amountMinor: 9_995 }), invoice: invoice() }).outcome).toBe("short");
  });

  it("returns errors, never throws, for bad data", () => {
    expect(reconcilePayment(null)).toMatchObject({ ok: false, code: "invalid_input" });
    expect(reconcilePayment({ payment: pay({ amountMinor: 1.5 }), invoice: invoice() })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(reconcilePayment({ payment: pay({ invoiceId: randomUUID() }), invoice: invoice() })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(reconcilePayment({ payment: pay({ currency: "USD" }), invoice: invoice() })).toMatchObject({ ok: false, code: "currency_mismatch" });
    expect(reconcilePayment({ payment: pay(), invoice: invoice({ status: "void" }) })).toMatchObject({ ok: false, code: "invoice_void" });
  });
});

describe("recordPayment: status writes", () => {
  function setup() {
    const db = createErpDb(":memory:");
    runMigrations(db);
    db.insert(inventory).values({ id: "inv-W", hubId: "shop", sku: "W", description: "W", qtyOnHand: 100, unit: "ea", updatedAt: "x" }).run();
    const lineId = randomUUID();
    const order = createSalesOrder({
      id: randomUUID(), hubId: "shop", customerRef: "c1", currency: "ZAR", now: NOW,
      lines: [{ id: lineId, sku: "W", description: "W", quantity: 2, unitPriceMinor: 5_000 }],
    });
    saveSalesOrder(db, order);
    confirmOrder(db, order.id, { vertical: "Reseller", now: NOW });
    return { db, order, lineId };
  }
  const orderStatus = (db: ReturnType<typeof setup>["db"], id: string) => db.select().from(salesOrders).where(eq(salesOrders.id, id)).get()!.status;
  const invStatus = (db: ReturnType<typeof setup>["db"], id: string) => db.select().from(customerInvoices).where(eq(customerInvoices.id, id)).get()!.status;
  const dispatchAll = (s: ReturnType<typeof setup>) =>
    dispatchOrder(s.db, s.order.id, { dispatchedBy: "did:key:z6MkActor", lines: [{ orderLineId: s.lineId, quantity: 2 }] }, { newId: randomUUID, now: NOW });

  it("generateInvoice moves a dispatched order to invoiced, and leaves a confirmed order alone", () => {
    const s = setup();
    const early = generateInvoice(s.db, s.order.id, { newId: randomUUID, invoiceNumber: "INV-A", now: NOW });
    expect(orderStatus(s.db, s.order.id)).toBe("confirmed");
    expect(early.status).toBe("issued");

    const t = setup();
    dispatchAll(t);
    generateInvoice(t.db, t.order.id, { newId: randomUUID, invoiceNumber: "INV-B", now: NOW });
    expect(orderStatus(t.db, t.order.id)).toBe("invoiced");
  });

  it("full match sets the invoice and the order to paid", () => {
    const s = setup();
    dispatchAll(s);
    const inv = generateInvoice(s.db, s.order.id, { newId: randomUUID, invoiceNumber: "INV-1", now: NOW });
    const r = recordPayment(s.db, pay({ invoiceId: inv.id, amountMinor: 10_000 }), { now: NOW });
    expect(r).toMatchObject({ ok: true, result: { outcome: "exact", invoiceStatus: "paid" } });
    expect(invStatus(s.db, inv.id)).toBe("paid");
    expect(orderStatus(s.db, s.order.id)).toBe("paid");
  });

  it("short payments keep the invoice open, then the last one closes it", () => {
    const s = setup();
    dispatchAll(s);
    const inv = generateInvoice(s.db, s.order.id, { newId: randomUUID, invoiceNumber: "INV-2", now: NOW });
    const a = recordPayment(s.db, pay({ id: "p-a", reference: "A", invoiceId: inv.id, amountMinor: 3_000 }), { now: NOW });
    expect(a).toMatchObject({ ok: true, result: { outcome: "short", balanceMinor: 7_000 } });
    expect(invStatus(s.db, inv.id)).toBe("issued");
    expect(orderStatus(s.db, s.order.id)).toBe("invoiced");

    const b = recordPayment(s.db, pay({ id: "p-b", reference: "B", invoiceId: inv.id, amountMinor: 7_000 }), { now: NOW });
    expect(b).toMatchObject({ ok: true, result: { outcome: "exact" } });
    expect(invStatus(s.db, inv.id)).toBe("paid");
    expect(orderStatus(s.db, s.order.id)).toBe("paid");
  });

  it("over-payment is stored as credit and settles the invoice", () => {
    const s = setup();
    dispatchAll(s);
    const inv = generateInvoice(s.db, s.order.id, { newId: randomUUID, invoiceNumber: "INV-3", now: NOW });
    recordPayment(s.db, pay({ invoiceId: inv.id, amountMinor: 11_000 }), { now: NOW });
    expect(s.db.select().from(customerPayments).get()).toMatchObject({ outcome: "over", appliedMinor: 10_000, creditMinor: 1_000 });
    expect(invStatus(s.db, inv.id)).toBe("paid");
    expect(orderStatus(s.db, s.order.id)).toBe("paid");
  });

  it("a duplicate is not stored and gives no second credit", () => {
    const s = setup();
    dispatchAll(s);
    const inv = generateInvoice(s.db, s.order.id, { newId: randomUUID, invoiceNumber: "INV-4", now: NOW });
    const p = pay({ invoiceId: inv.id, amountMinor: 4_000 });
    recordPayment(s.db, p, { now: NOW });
    expect(recordPayment(s.db, p)).toMatchObject({ ok: true, result: { outcome: "duplicate", creditMinor: 0, balanceMinor: 6_000 } });
    expect(recordPayment(s.db, { ...p, id: "other-id" })).toMatchObject({ ok: true, result: { outcome: "duplicate" } });
    expect(s.db.select().from(customerPayments).all()).toHaveLength(1);
    expect(invStatus(s.db, inv.id)).toBe("issued");
  });

  it("a paid confirmed order that was never dispatched stays confirmed", () => {
    const s = setup();
    const inv = generateInvoice(s.db, s.order.id, { newId: randomUUID, invoiceNumber: "INV-5", now: NOW });
    recordPayment(s.db, pay({ invoiceId: inv.id }), { now: NOW });
    expect(invStatus(s.db, inv.id)).toBe("paid");
    expect(orderStatus(s.db, s.order.id)).toBe("confirmed");
  });

  it("returns errors and writes nothing for bad input, an unknown invoice, or a void invoice", () => {
    const s = setup();
    const inv = generateInvoice(s.db, s.order.id, { newId: randomUUID, invoiceNumber: "INV-6", now: NOW });
    expect(recordPayment(s.db, { nope: true })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(recordPayment(s.db, pay())).toMatchObject({ ok: false, code: "invoice_not_found" });
    expect(recordPayment(s.db, pay({ invoiceId: inv.id, currency: "USD" }))).toMatchObject({ ok: false, code: "currency_mismatch" });
    s.db.update(customerInvoices).set({ status: "void" }).where(eq(customerInvoices.id, inv.id)).run();
    expect(recordPayment(s.db, pay({ invoiceId: inv.id }))).toMatchObject({ ok: false, code: "invoice_void" });
    expect(s.db.select().from(customerPayments).all()).toHaveLength(0);
  });
});
