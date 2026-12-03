// TASK-ERP-040 — O2C schemas, tables, fuzz tests
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import {
  salesOrders, salesOrderLines, leases, dispatchRecords, dispatchLines,
  customerInvoices, customerInvoiceLines, invoiceAmendments,
} from "../src/db/schema.js";
import {
  SalesOrderSchema, LeaseSchema, AnySalesOrderSchema, DispatchRecordSchema, CustomerInvoiceSchema,
  InvoiceAmendmentSchema, SALES_ORDER_STATUSES, INVOICE_STATUSES,
} from "../src/order-to-cash/schemas.js";
import { lineTotalMinor } from "../src/procure-to-pay/schemas.js";

const RUNS = { numRuns: 500 };
const DID = "did:key:z6MkTest";
const T0 = "2026-12-01T10:00:00.000Z";

// ── Fixtures ─────────────────────────────────────────────────────────────────
const L1 = randomUUID(), L2 = randomUUID();
const order = (over: Record<string, unknown> = {}) => ({
  id: randomUUID(), hubId: "h1", customerRef: "cust-1", variant: "Standard", status: "draft", currency: "ZAR",
  totalMinor: 25_000 + 1_500, createdAt: T0, updatedAt: T0,
  lines: [
    { id: L1, sku: "A", description: "A", quantity: 10, unitPriceMinor: 2_500, lineTotalMinor: 25_000 },
    { id: L2, sku: "B", description: "B", quantity: 3, unitPriceMinor: 500, lineTotalMinor: 1_500 },
  ],
  ...over,
});
const lease = (over: Record<string, unknown> = {}) => ({
  ...order({ variant: "Lease" }), leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: 850_000, ...over,
});
const invoice = (over: Record<string, unknown> = {}) => ({
  id: randomUUID(), orderId: randomUUID(), invoiceNumber: "INV-1", currency: "ZAR", status: "issued", totalMinor: 5_000,
  issuedAt: T0, lines: [{ id: randomUUID(), orderLineId: L1, quantity: 2, unitPriceMinor: 2_500, lineTotalMinor: 5_000 }], ...over,
});
const amendment = (over: Record<string, unknown> = {}) => ({
  id: randomUUID(), invoiceId: randomUUID(), invoiceLineId: randomUUID(), field: "price", oldValue: 2_500, newValue: 2_300,
  reason: "Agreed discount", amendedBy: DID, amendedAt: T0, ...over,
});
const dispatch = (over: Record<string, unknown> = {}) => ({
  id: randomUUID(), orderId: randomUUID(), dispatchedBy: DID, dispatchedAt: T0,
  lines: [{ id: randomUUID(), orderLineId: L1, quantity: 4 }], ...over,
});

describe("SalesOrder", () => {
  it("valid parses; invalid throws", () => {
    const o = order();
    expect(SalesOrderSchema.parse(o)).toEqual(o);
    expect(() => SalesOrderSchema.parse(order({ lines: [] }))).toThrow();
    expect(() => SalesOrderSchema.parse(order({ status: "weird" }))).toThrow();
    expect(() => SalesOrderSchema.parse(order({ currency: "zar" }))).toThrow();
    expect(() => SalesOrderSchema.parse(order({ totalMinor: 1 }))).toThrow(/sum of line totals/);
    expect(() => SalesOrderSchema.parse(order({ updatedAt: "2026-01-01T00:00:00.000Z" }))).toThrow(/before createdAt/);
    expect(() => SalesOrderSchema.parse(order({ customerDid: "farm" }))).toThrow();
    expect(SalesOrderSchema.parse(order({ customerDid: DID })).customerDid).toBe(DID);
  });

  it("rejects wrong line totals, duplicate line ids and fractional prices", () => {
    const o = order();
    expect(() => SalesOrderSchema.parse({ ...o, lines: [{ ...o.lines[0], lineTotalMinor: 1 }, o.lines[1]] })).toThrow(/round/);
    expect(() => SalesOrderSchema.parse({ ...o, lines: [o.lines[0], { ...o.lines[1], id: L1 }] })).toThrow(/unique/);
    expect(() => SalesOrderSchema.parse({ ...o, lines: [{ ...o.lines[0], unitPriceMinor: 1.5 }, o.lines[1]] })).toThrow();
  });

  it("does not accept a Lease as a Standard order", () => {
    expect(() => SalesOrderSchema.parse(lease())).toThrow();
  });
});

describe("Lease", () => {
  it("requires leaseStartDate, leaseEndDate and monthlyRentZAR", () => {
    const l = lease();
    expect(LeaseSchema.parse(l)).toEqual(l);
    for (const field of ["leaseStartDate", "leaseEndDate", "monthlyRentZAR"]) {
      const { [field]: _removed, ...without } = l as Record<string, unknown>;
      expect(() => LeaseSchema.parse(without), field).toThrow();
    }
  });

  it("rejects an end date on or before the start, bad dates, non-ZAR and negative rent", () => {
    expect(() => LeaseSchema.parse(lease({ leaseEndDate: "2027-01-01" }))).toThrow(/after leaseStartDate/);
    expect(() => LeaseSchema.parse(lease({ leaseEndDate: "2026-06-01" }))).toThrow();
    expect(() => LeaseSchema.parse(lease({ leaseStartDate: "2027-13-01" }))).toThrow();
    expect(() => LeaseSchema.parse(lease({ leaseStartDate: "2027-01-01T00:00:00Z" }))).toThrow();
    expect(() => LeaseSchema.parse(lease({ currency: "USD" }))).toThrow(/ZAR/);
    expect(() => LeaseSchema.parse(lease({ monthlyRentZAR: -1 }))).toThrow();
    expect(() => LeaseSchema.parse(lease({ monthlyRentZAR: 10.5 }))).toThrow();
  });

  it("also applies the sales-order rules (totals, lines)", () => {
    expect(() => LeaseSchema.parse(lease({ totalMinor: 7 }))).toThrow(/sum of line totals/);
    expect(() => LeaseSchema.parse(lease({ lines: [] }))).toThrow();
  });

  it("AnySalesOrderSchema picks the right shape by variant", () => {
    expect(AnySalesOrderSchema.parse(order()).variant).toBe("Standard");
    expect(AnySalesOrderSchema.parse(lease()).variant).toBe("Lease");
    const { leaseStartDate: _x, ...leaseWithoutStart } = lease() as Record<string, unknown>;
    expect(() => AnySalesOrderSchema.parse(leaseWithoutStart)).toThrow();
  });
});

describe("DispatchRecord", () => {
  it("validates", () => {
    const d = dispatch();
    expect(DispatchRecordSchema.parse(d)).toEqual(d);
    expect(() => DispatchRecordSchema.parse(dispatch({ lines: [] }))).toThrow();
    const line = (dispatch().lines as Array<Record<string, unknown>>)[0]!;
    expect(() => DispatchRecordSchema.parse(dispatch({ lines: [{ ...line, quantity: 0 }] }))).toThrow();
    expect(() => DispatchRecordSchema.parse(dispatch({ lines: [line, { ...line, id: randomUUID() }] }))).toThrow(/only once/);
    expect(() => DispatchRecordSchema.parse(dispatch({ dispatchedBy: "nobody" }))).toThrow();
    expect(DispatchRecordSchema.parse(dispatch({ shipmentId: randomUUID() })).shipmentId).toBeDefined();
  });
});

describe("CustomerInvoice", () => {
  it("validates totals, duplicates and dates", () => {
    const i = invoice();
    expect(CustomerInvoiceSchema.parse(i)).toEqual(i);
    expect(() => CustomerInvoiceSchema.parse(invoice({ totalMinor: 4_999 }))).toThrow(/sum of line totals/);
    expect(() => CustomerInvoiceSchema.parse(invoice({ status: "weird" }))).toThrow();
    expect(() => CustomerInvoiceSchema.parse(invoice({ dueAt: "2026-01-01T00:00:00.000Z" }))).toThrow(/before issuedAt/);
    const l = (invoice().lines as Array<Record<string, unknown>>)[0]!;
    expect(() => CustomerInvoiceSchema.parse(invoice({ lines: [l, { ...l, id: randomUUID() }], totalMinor: 10_000 }))).toThrow(/only once/);
    expect(() => CustomerInvoiceSchema.parse(invoice({ lines: [l, { ...l, orderLineId: L2 }], totalMinor: 10_000 }))).toThrow(/unique/);
  });
});

describe("InvoiceAmendment", () => {
  it("validates, and a reason is mandatory", () => {
    const a = amendment();
    expect(InvoiceAmendmentSchema.parse(a)).toEqual(a);
    expect(() => InvoiceAmendmentSchema.parse(amendment({ reason: "" }))).toThrow();
    expect(() => InvoiceAmendmentSchema.parse(amendment({ reason: "   " }))).toThrow();
    expect(() => InvoiceAmendmentSchema.parse(amendment({ newValue: 2_500 }))).toThrow(/change the value/);
    expect(() => InvoiceAmendmentSchema.parse(amendment({ field: "colour" }))).toThrow();
    expect(() => InvoiceAmendmentSchema.parse(amendment({ amendedBy: "x" }))).toThrow();
  });

  it("price must be whole minor units >= 0, quantity must be > 0", () => {
    expect(() => InvoiceAmendmentSchema.parse(amendment({ newValue: 10.5 }))).toThrow(/whole number/);
    expect(() => InvoiceAmendmentSchema.parse(amendment({ newValue: -1 }))).toThrow(/whole number/);
    expect(InvoiceAmendmentSchema.parse(amendment({ newValue: 0 })).newValue).toBe(0); // a free item is allowed
    expect(InvoiceAmendmentSchema.parse(amendment({ field: "quantity", oldValue: 2, newValue: 1.5 })).newValue).toBe(1.5);
    expect(() => InvoiceAmendmentSchema.parse(amendment({ field: "quantity", oldValue: 2, newValue: 0 }))).toThrow(/greater than 0/);
    expect(() => InvoiceAmendmentSchema.parse(amendment({ field: "quantity", oldValue: -1, newValue: 2 }))).toThrow(/greater than 0/);
  });
});

describe("fuzz (500 cases each)", () => {
  const uuid = fc.uuid();
  const nonEmpty = fc.string({ minLength: 1, maxLength: 20 });
  const did = nonEmpty.map((s) => `did:key:${s}`);
  const dateMs = fc.integer({ min: Date.parse("2000-01-01"), max: Date.parse("2090-01-01") });
  const iso = dateMs.map((ms) => new Date(ms).toISOString());
  const qty = fc.double({ min: 0.001, max: 10_000, noNaN: true });
  const minor = fc.integer({ min: 0, max: 10_000_000 });
  const ccy = fc.constantFrom("ZAR", "USD", "EUR");
  const distinct = <T>(xs: T[], key: (x: T) => string) => new Set(xs.map(key)).size === xs.length;

  const line = fc.record({ id: uuid, sku: nonEmpty, description: nonEmpty, quantity: qty, unitPriceMinor: minor })
    .map((l) => ({ ...l, lineTotalMinor: lineTotalMinor(l.quantity, l.unitPriceMinor) }));
  const orderBase = fc.record({
    id: uuid, hubId: nonEmpty, customerRef: nonEmpty, status: fc.constantFrom(...SALES_ORDER_STATUSES),
    currency: ccy, lines: fc.array(line, { minLength: 1, maxLength: 5 }), t0: dateMs, dt: fc.integer({ min: 0, max: 1e9 }),
  }).filter((o) => distinct(o.lines, (l) => l.id)).map(({ t0, dt, lines, ...r }) => ({
    ...r, lines, totalMinor: lines.reduce((s, l) => s + l.lineTotalMinor, 0),
    createdAt: new Date(t0).toISOString(), updatedAt: new Date(t0 + dt).toISOString(),
  }));
  const validOrder = orderBase.map((o) => ({ ...o, variant: "Standard" }));
  const validLease = fc.tuple(orderBase, fc.integer({ min: 0, max: 20_000 }), fc.integer({ min: 1, max: 4_000 }), minor).map(
    ([o, startDay, span, rent]) => ({
      ...o, variant: "Lease", currency: "ZAR",
      leaseStartDate: new Date(Date.UTC(2020, 0, 1) + startDay * 86_400_000).toISOString().slice(0, 10),
      leaseEndDate: new Date(Date.UTC(2020, 0, 1) + (startDay + span) * 86_400_000).toISOString().slice(0, 10),
      monthlyRentZAR: rent,
    })
  );
  const validDispatch = fc.record({
    id: uuid, orderId: uuid, dispatchedBy: did, dispatchedAt: iso, shipmentId: fc.option(uuid, { nil: undefined }),
    lines: fc.array(fc.record({ id: uuid, orderLineId: uuid, quantity: qty, lotId: fc.option(uuid, { nil: undefined }) }), { minLength: 1, maxLength: 5 }),
  }).filter((d) => distinct(d.lines, (l) => l.orderLineId));
  const validInvoice = fc.record({
    id: uuid, orderId: uuid, invoiceNumber: nonEmpty, currency: ccy, status: fc.constantFrom(...INVOICE_STATUSES), issuedAt: iso,
    lines: fc.array(fc.record({ id: uuid, orderLineId: uuid, quantity: qty, unitPriceMinor: minor }), { minLength: 1, maxLength: 5 }),
  }).filter((i) => distinct(i.lines, (l) => l.id) && distinct(i.lines, (l) => l.orderLineId)).map((i) => {
    const lines = i.lines.map((l) => ({ ...l, lineTotalMinor: lineTotalMinor(l.quantity, l.unitPriceMinor) }));
    return { ...i, lines, totalMinor: lines.reduce((s, l) => s + l.lineTotalMinor, 0) };
  });
  const validAmendment = fc.oneof(
    fc.record({ field: fc.constant("price"), a: minor, b: minor }),
    fc.record({ field: fc.constant("quantity"), a: qty, b: qty })
  ).filter((x) => x.a !== x.b).chain((x) =>
    fc.record({ id: uuid, invoiceId: uuid, invoiceLineId: uuid, reason: nonEmpty.filter((s) => s.trim().length > 0), amendedBy: did, amendedAt: iso })
      .map((r) => ({ ...r, field: x.field, oldValue: x.a, newValue: x.b }))
  );

  it("accepts every valid order, lease, dispatch, invoice and amendment", () => {
    fc.assert(fc.property(validOrder, (o) => SalesOrderSchema.safeParse(o).success), RUNS);
    fc.assert(fc.property(validLease, (l) => LeaseSchema.safeParse(l).success && AnySalesOrderSchema.safeParse(l).success), RUNS);
    fc.assert(fc.property(validDispatch, (d) => DispatchRecordSchema.safeParse(d).success), RUNS);
    fc.assert(fc.property(validInvoice, (i) => CustomerInvoiceSchema.safeParse(i).success), RUNS);
    fc.assert(fc.property(validAmendment, (a) => InvoiceAmendmentSchema.safeParse(a).success), RUNS);
  });

  it("never accepts arbitrary junk", () => {
    fc.assert(
      fc.property(fc.anything(), (x) =>
        !SalesOrderSchema.safeParse(x).success && !LeaseSchema.safeParse(x).success && !AnySalesOrderSchema.safeParse(x).success &&
        !DispatchRecordSchema.safeParse(x).success && !CustomerInvoiceSchema.safeParse(x).success && !InvoiceAmendmentSchema.safeParse(x).success
      ),
      RUNS
    );
  });

  it("rejects a valid object with one broken field", () => {
    fc.assert(fc.property(validOrder, fc.constantFrom("id", "status", "currency", "createdAt", "variant"),
      (o, f) => !SalesOrderSchema.safeParse({ ...o, [f]: 42 }).success), RUNS);
    fc.assert(fc.property(validOrder, (o) => !SalesOrderSchema.safeParse({ ...o, totalMinor: o.totalMinor + 1 }).success), RUNS);
    fc.assert(fc.property(validLease, fc.constantFrom("leaseStartDate", "leaseEndDate"),
      (l, f) => !LeaseSchema.safeParse({ ...l, [f]: 42 }).success), RUNS);
    fc.assert(fc.property(validLease, (l) => !LeaseSchema.safeParse({ ...l, monthlyRentZAR: l.monthlyRentZAR + 0.5 }).success), RUNS);
    fc.assert(fc.property(validLease, (l) => !LeaseSchema.safeParse({ ...l, leaseEndDate: l.leaseStartDate }).success), RUNS);
    fc.assert(fc.property(validDispatch, fc.constantFrom("id", "orderId", "dispatchedBy", "dispatchedAt"),
      (d, f) => !DispatchRecordSchema.safeParse({ ...d, [f]: 42 }).success), RUNS);
    fc.assert(fc.property(validInvoice, (i) => !CustomerInvoiceSchema.safeParse({ ...i, totalMinor: i.totalMinor + 1 }).success), RUNS);
    fc.assert(fc.property(validAmendment, fc.constantFrom("id", "field", "reason", "amendedBy", "amendedAt"),
      (a, f) => !InvoiceAmendmentSchema.safeParse({ ...a, [f]: 42 }).success), RUNS);
    fc.assert(fc.property(validAmendment, (a) => !InvoiceAmendmentSchema.safeParse({ ...a, newValue: a.oldValue }).success), RUNS);
  });
});

describe("tables", () => {
  function setup() {
    const db = createErpDb(":memory:");
    runMigrations(db);
    const orderId = randomUUID(), lineId = randomUUID(), invId = randomUUID(), invLineId = randomUUID(), dispId = randomUUID();
    db.insert(salesOrders).values({ id: orderId, hubId: "h", customerRef: "c", currency: "ZAR", totalMinor: 100, createdAt: T0, updatedAt: T0 }).run();
    db.insert(salesOrderLines).values({ id: lineId, orderId, sku: "A", description: "A", quantity: 1, unitPriceMinor: 100, lineTotalMinor: 100 }).run();
    db.insert(customerInvoices).values({ id: invId, orderId, invoiceNumber: "INV-1", currency: "ZAR", totalMinor: 100, issuedAt: T0 }).run();
    db.insert(customerInvoiceLines).values({ id: invLineId, invoiceId: invId, orderLineId: lineId, quantity: 1, unitPriceMinor: 100, lineTotalMinor: 100 }).run();
    db.insert(dispatchRecords).values({ id: dispId, orderId, dispatchedBy: DID, dispatchedAt: T0 }).run();
    return { db, orderId, lineId, invId, invLineId, dispId };
  }
  const amend = (s: ReturnType<typeof setup>, over = {}) => ({
    id: randomUUID(), invoiceId: s.invId, invoiceLineId: s.invLineId, field: "price", oldValue: 100, newValue: 90,
    reason: "discount", amendedBy: DID, amendedAt: T0, ...over,
  });

  it("stores an order, defaults to draft/Standard, and a lease row", () => {
    const s = setup();
    expect(s.db.select().from(salesOrders).get()).toMatchObject({ status: "draft", variant: "Standard" });
    const leaseOrder = randomUUID();
    s.db.insert(salesOrders).values({ id: leaseOrder, hubId: "h", customerRef: "t", variant: "Lease", currency: "ZAR", totalMinor: 0, createdAt: T0, updatedAt: T0 }).run();
    s.db.insert(leases).values({ orderId: leaseOrder, leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: 850_000 }).run();
    expect(s.db.select().from(leases).where(eq(leases.orderId, leaseOrder)).get()!.monthlyRentZAR).toBe(850_000);
  });

  it("enforces CHECK constraints", () => {
    const s = setup();
    const base = { hubId: "h", customerRef: "c", currency: "ZAR", totalMinor: 0, createdAt: T0, updatedAt: T0 };
    expect(() => s.db.insert(salesOrders).values({ ...base, id: randomUUID(), status: "weird" }).run()).toThrow();
    expect(() => s.db.insert(salesOrders).values({ ...base, id: randomUUID(), variant: "Rental" }).run()).toThrow();
    expect(() => s.db.insert(salesOrders).values({ ...base, id: randomUUID(), totalMinor: -1 }).run()).toThrow();
    expect(() => s.db.insert(salesOrderLines).values({ id: randomUUID(), orderId: s.orderId, sku: "x", description: "x", quantity: 0, unitPriceMinor: 1, lineTotalMinor: 0 }).run()).toThrow();
    expect(() => s.db.insert(leases).values({ orderId: s.orderId, leaseStartDate: "2027-05-01", leaseEndDate: "2027-05-01", monthlyRentZAR: 1 }).run()).toThrow();
    expect(() => s.db.insert(leases).values({ orderId: s.orderId, leaseStartDate: "2027-05-01", leaseEndDate: "2027-06-01", monthlyRentZAR: -1 }).run()).toThrow();
    expect(() => s.db.insert(customerInvoices).values({ id: randomUUID(), orderId: s.orderId, invoiceNumber: "X", currency: "ZAR", status: "weird", totalMinor: 0, issuedAt: T0 }).run()).toThrow();
  });

  it("enforces foreign keys and unique constraints", () => {
    const s = setup();
    expect(() => s.db.insert(salesOrderLines).values({ id: randomUUID(), orderId: "nope", sku: "x", description: "x", quantity: 1, unitPriceMinor: 1, lineTotalMinor: 1 }).run()).toThrow();
    expect(() => s.db.insert(dispatchLines).values({ id: randomUUID(), dispatchId: "nope", orderLineId: s.lineId, quantity: 1 }).run()).toThrow();
    s.db.insert(dispatchLines).values({ id: randomUUID(), dispatchId: s.dispId, orderLineId: s.lineId, quantity: 1 }).run();
    expect(() => s.db.insert(dispatchLines).values({ id: randomUUID(), dispatchId: s.dispId, orderLineId: s.lineId, quantity: 1 }).run()).toThrow(); // same line twice
    expect(() => s.db.insert(dispatchLines).values({ id: randomUUID(), dispatchId: s.dispId, orderLineId: randomUUID(), quantity: 0 }).run()).toThrow();
    expect(() => s.db.insert(customerInvoices).values({ id: randomUUID(), orderId: s.orderId, invoiceNumber: "INV-1", currency: "ZAR", totalMinor: 0, issuedAt: T0 }).run()).toThrow(); // duplicate number
    expect(() => s.db.insert(customerInvoiceLines).values({ id: randomUUID(), invoiceId: s.invId, orderLineId: s.lineId, quantity: 1, unitPriceMinor: 1, lineTotalMinor: 1 }).run()).toThrow(); // line billed twice
  });

  it("stores an amendment and rejects bad ones", () => {
    const s = setup();
    s.db.insert(invoiceAmendments).values(amend(s)).run();
    expect(() => s.db.insert(invoiceAmendments).values(amend(s, { field: "colour" })).run()).toThrow();
    expect(() => s.db.insert(invoiceAmendments).values(amend(s, { reason: "   " })).run()).toThrow();
    expect(() => s.db.insert(invoiceAmendments).values(amend(s, { newValue: 100 })).run()).toThrow(); // unchanged
    expect(() => s.db.insert(invoiceAmendments).values(amend(s, { invoiceLineId: "nope" })).run()).toThrow();
  });

  it("invoice_amendments is append-only: UPDATE and DELETE are aborted by triggers", () => {
    const s = setup();
    const a = amend(s);
    s.db.insert(invoiceAmendments).values(a).run();
    expect(() => s.db.update(invoiceAmendments).set({ newValue: 1 }).where(eq(invoiceAmendments.id, a.id)).run()).toThrow(/append-only/);
    expect(() => s.db.update(invoiceAmendments).set({ reason: "changed" }).run()).toThrow(/append-only/);
    expect(() => s.db.delete(invoiceAmendments).where(eq(invoiceAmendments.id, a.id)).run()).toThrow(/append-only/);
    expect(() => s.db.delete(invoiceAmendments).run()).toThrow(/append-only/);
    expect(s.db.select().from(invoiceAmendments).get()).toMatchObject({ newValue: 90, reason: "discount" });
  });
});
