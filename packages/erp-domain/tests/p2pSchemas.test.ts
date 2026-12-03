// TASK-ERP-030 — P2P schemas, tables, fuzz tests
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import {
  purchaseOrders, purchaseOrderLines, grns, grnLines,
  supplierInvoices, supplierInvoiceLines, matchExceptions,
} from "../src/db/schema.js";
import {
  PurchaseOrderSchema, PurchaseOrderLineSchema, GoodsReceiptNoteSchema,
  SupplierInvoiceSchema, MatchExceptionSchema, PO_STATUSES, lineTotalMinor,
} from "../src/procure-to-pay/schemas.js";

const RUNS = { numRuns: 500 };

// ── Arbitraries ──────────────────────────────────────────────────────────────
const uuid = fc.uuid();
const nonEmpty = fc.string({ minLength: 1, maxLength: 20 });
const did = nonEmpty.map((s) => `did:key:${s}`);
const dateMs = fc.integer({ min: Date.parse("2000-01-01"), max: Date.parse("2100-01-01") });
const iso = dateMs.map((ms) => new Date(ms).toISOString());
const qty = fc.double({ min: 0.001, max: 10_000, noNaN: true });
const minor = fc.integer({ min: 0, max: 10_000_000 });
const ccy = fc.constantFrom("ZAR", "USD", "EUR");

const poLine = fc.record({ id: uuid, sku: nonEmpty, description: nonEmpty, quantity: qty, unitPriceMinor: minor })
  .map((l) => ({ ...l, lineTotalMinor: lineTotalMinor(l.quantity, l.unitPriceMinor) }));

const validPo = fc.record({
  id: uuid, hubId: nonEmpty, supplierDid: did, status: fc.constantFrom(...PO_STATUSES),
  currency: ccy, lines: fc.array(poLine, { minLength: 1, maxLength: 6 }), t0: dateMs, dt: fc.integer({ min: 0, max: 1e9 }),
}).filter((p) => new Set(p.lines.map((l) => l.id)).size === p.lines.length)
  .map(({ t0, dt, lines, ...rest }) => ({
    ...rest, lines,
    totalMinor: lines.reduce((s, l) => s + l.lineTotalMinor, 0),
    createdAt: new Date(t0).toISOString(), updatedAt: new Date(t0 + dt).toISOString(),
  }));

const distinctBy = <T>(xs: T[], key: (x: T) => string) => new Set(xs.map(key)).size === xs.length;

const validGrn = fc.record({
  id: uuid, poId: uuid, receivedBy: did, receivedAt: iso, notes: fc.option(fc.string(), { nil: undefined }),
  lines: fc.array(fc.record({ id: uuid, poLineId: uuid, received: qty, lotId: fc.option(uuid, { nil: undefined }) }), { minLength: 1, maxLength: 6 }),
}).filter((g) => distinctBy(g.lines, (l) => l.poLineId));

const validInvoice = fc.record({
  id: uuid, poId: uuid, supplierDid: did, invoiceNumber: nonEmpty, currency: ccy, issuedAt: iso, createdAt: iso,
  lines: fc.array(fc.record({ id: uuid, poLineId: uuid, quantity: qty, unitPriceMinor: minor }), { minLength: 1, maxLength: 6 }),
}).filter((i) => distinctBy(i.lines, (l) => l.poLineId))
  .map((i) => ({ ...i, totalMinor: i.lines.reduce((s, l) => s + lineTotalMinor(l.quantity, l.unitPriceMinor), 0) }));

const validException = fc.record({
  id: uuid, poId: uuid, grnId: uuid, invoiceId: uuid, poLineId: uuid,
  field: fc.constantFrom("quantity", "price"),
  poValue: fc.double({ noNaN: true, noDefaultInfinity: true }),
  grnValue: fc.double({ noNaN: true, noDefaultInfinity: true }),
  invoiceValue: fc.double({ noNaN: true, noDefaultInfinity: true }),
  createdAt: iso, resolvedAt: iso, resolved: fc.boolean(),
}).map(({ resolved, resolvedAt, ...e }) =>
  resolved ? { ...e, status: "resolved", resolvedAt } : { ...e, status: "open" });

// ── Fixtures ─────────────────────────────────────────────────────────────────
const L1 = randomUUID(), L2 = randomUUID();
const po = () => ({
  id: randomUUID(), hubId: "farm", supplierDid: "did:key:z6MkSupplier", status: "draft", currency: "ZAR",
  totalMinor: 25_000 + 1_500,
  lines: [
    { id: L1, sku: "SEED", description: "Seed", quantity: 10, unitPriceMinor: 2_500, lineTotalMinor: 25_000 },
    { id: L2, sku: "TWINE", description: "Twine", quantity: 3, unitPriceMinor: 500, lineTotalMinor: 1_500 },
  ],
  createdAt: "2026-12-03T10:00:00.000Z", updatedAt: "2026-12-03T10:00:00.000Z",
});

describe("ERP-030 zod schemas: fixtures", () => {
  it("PurchaseOrder: valid parses, invalid throws", () => {
    const valid = po();
    expect(PurchaseOrderSchema.parse(valid)).toEqual(valid);
    expect(() => PurchaseOrderSchema.parse({ ...po(), lines: [] })).toThrow();
    expect(() => PurchaseOrderSchema.parse({ ...po(), status: "weird" })).toThrow();
    expect(() => PurchaseOrderSchema.parse({ ...po(), currency: "zar" })).toThrow();
    expect(() => PurchaseOrderSchema.parse({ ...po(), totalMinor: 1 })).toThrow(/sum of line totals/);
    expect(() => PurchaseOrderSchema.parse({ ...po(), updatedAt: "2026-01-01T00:00:00.000Z" })).toThrow(/before createdAt/);
  });

  it("PurchaseOrder: rejects duplicate line ids and wrong line totals", () => {
    const p = po();
    expect(() => PurchaseOrderSchema.parse({ ...p, lines: [p.lines[0], { ...p.lines[1], id: L1 }] })).toThrow(/unique/);
    expect(PurchaseOrderLineSchema.safeParse({ ...p.lines[0], lineTotalMinor: 1 }).success).toBe(false);
    expect(PurchaseOrderLineSchema.safeParse({ ...p.lines[0], unitPriceMinor: 1.5 }).success).toBe(false);
    expect(PurchaseOrderLineSchema.safeParse({ ...p.lines[0], quantity: 0 }).success).toBe(false);
  });

  it("GoodsReceiptNote: valid parses; empty, duplicate-line and bad quantities throw", () => {
    const g = { id: randomUUID(), poId: randomUUID(), receivedBy: "did:key:z6Mk", receivedAt: "2026-12-04T00:00:00.000Z",
      lines: [{ id: randomUUID(), poLineId: L1, received: 4 }] };
    expect(GoodsReceiptNoteSchema.parse(g)).toEqual(g);
    expect(() => GoodsReceiptNoteSchema.parse({ ...g, lines: [] })).toThrow();
    expect(() => GoodsReceiptNoteSchema.parse({ ...g, lines: [g.lines[0], { ...g.lines[0], id: randomUUID() }] })).toThrow(/only once/);
    expect(() => GoodsReceiptNoteSchema.parse({ ...g, lines: [{ ...g.lines[0], received: 0 }] })).toThrow();
  });

  it("SupplierInvoice: total must equal the line sum", () => {
    const inv = { id: randomUUID(), poId: randomUUID(), supplierDid: "did:key:z6Mk", invoiceNumber: "INV-1", currency: "ZAR",
      totalMinor: 5_000, issuedAt: "2026-12-05T00:00:00.000Z", createdAt: "2026-12-05T00:00:00.000Z",
      lines: [{ id: randomUUID(), poLineId: L1, quantity: 2, unitPriceMinor: 2_500 }] };
    expect(SupplierInvoiceSchema.parse(inv)).toEqual(inv);
    expect(() => SupplierInvoiceSchema.parse({ ...inv, totalMinor: 4_999 })).toThrow(/sum of line totals/);
    expect(() => SupplierInvoiceSchema.parse({ ...inv, lines: [inv.lines[0], { ...inv.lines[0], id: randomUUID() }] })).toThrow(/only once/);
  });

  it("MatchException: resolved needs resolvedAt, open must not have it", () => {
    const e = { id: randomUUID(), poId: randomUUID(), grnId: randomUUID(), invoiceId: randomUUID(), poLineId: L1,
      field: "price", poValue: 2500, grnValue: 2500, invoiceValue: 2900, status: "open", createdAt: "2026-12-05T00:00:00.000Z" };
    expect(MatchExceptionSchema.parse(e)).toEqual(e);
    expect(() => MatchExceptionSchema.parse({ ...e, status: "resolved" })).toThrow(/needs resolvedAt/);
    expect(() => MatchExceptionSchema.parse({ ...e, resolvedAt: "2026-12-06T00:00:00.000Z" })).toThrow(/cannot have resolvedAt/);
    expect(() => MatchExceptionSchema.parse({ ...e, field: "colour" })).toThrow();
    expect(() => MatchExceptionSchema.parse({ ...e, invoiceValue: Infinity })).toThrow();
  });
});

describe("ERP-030 zod schemas: fuzz (500 cases each)", () => {
  it("accepts every valid PurchaseOrder", () => {
    fc.assert(fc.property(validPo, (p) => PurchaseOrderSchema.safeParse(p).success), RUNS);
  });
  it("accepts every valid GoodsReceiptNote", () => {
    fc.assert(fc.property(validGrn, (g) => GoodsReceiptNoteSchema.safeParse(g).success), RUNS);
  });
  it("accepts every valid SupplierInvoice", () => {
    fc.assert(fc.property(validInvoice, (i) => SupplierInvoiceSchema.safeParse(i).success), RUNS);
  });
  it("accepts every valid MatchException", () => {
    fc.assert(fc.property(validException, (e) => MatchExceptionSchema.safeParse(e).success), RUNS);
  });

  it("never accepts arbitrary junk", () => {
    fc.assert(
      fc.property(fc.anything(), (x) =>
        !PurchaseOrderSchema.safeParse(x).success && !GoodsReceiptNoteSchema.safeParse(x).success &&
        !SupplierInvoiceSchema.safeParse(x).success && !MatchExceptionSchema.safeParse(x).success
      ),
      RUNS
    );
  });

  it("rejects a valid object with one broken field", () => {
    fc.assert(fc.property(validPo, fc.constantFrom("id", "supplierDid", "status", "currency", "createdAt"),
      (p, f) => !PurchaseOrderSchema.safeParse({ ...p, [f]: 42 }).success), RUNS);
    fc.assert(fc.property(validPo, (p) => !PurchaseOrderSchema.safeParse({ ...p, totalMinor: p.totalMinor + 1 }).success), RUNS);
    fc.assert(fc.property(validGrn, fc.constantFrom("id", "poId", "receivedBy", "receivedAt"),
      (g, f) => !GoodsReceiptNoteSchema.safeParse({ ...g, [f]: 42 }).success), RUNS);
    fc.assert(fc.property(validInvoice, (i) => !SupplierInvoiceSchema.safeParse({ ...i, totalMinor: i.totalMinor + 1 }).success), RUNS);
    fc.assert(fc.property(validException, fc.constantFrom("id", "field", "status", "createdAt"),
      (e, f) => !MatchExceptionSchema.safeParse({ ...e, [f]: 42 }).success), RUNS);
  });
});

describe("ERP-030 tables", () => {
  function setup() {
    const db = createErpDb(":memory:");
    runMigrations(db);
    const poId = randomUUID(), lineId = randomUUID(), grnId = randomUUID(), invId = randomUUID();
    db.insert(purchaseOrders).values({ id: poId, hubId: "farm", supplierDid: "did:key:z6MkS", totalMinor: 100, createdAt: "x", updatedAt: "x" }).run();
    db.insert(purchaseOrderLines).values({ id: lineId, poId, sku: "S", description: "S", quantity: 1, unitPriceMinor: 100, lineTotal: 100 }).run();
    db.insert(grns).values({ id: grnId, poId, receivedBy: "did:key:z6MkA", receivedAt: "x" }).run();
    db.insert(supplierInvoices).values({ id: invId, poId, supplierDid: "did:key:z6MkS", invoiceNumber: "INV-1", currency: "ZAR", totalMinor: 100, issuedAt: "x", createdAt: "x" }).run();
    return { db, poId, lineId, grnId, invId };
  }
  const exception = (s: ReturnType<typeof setup>, over = {}) => ({
    id: randomUUID(), poId: s.poId, grnId: s.grnId, invoiceId: s.invId, poLineId: s.lineId,
    field: "price", poValue: 100, grnValue: 100, invoiceValue: 120, createdAt: "x", ...over,
  });

  it("stores receipt lines, invoice lines and an open exception", () => {
    const s = setup();
    s.db.insert(grnLines).values({ id: randomUUID(), grnId: s.grnId, poLineId: s.lineId, received: 1 }).run();
    s.db.insert(supplierInvoiceLines).values({ id: randomUUID(), invoiceId: s.invId, poLineId: s.lineId, quantity: 1, unitPriceMinor: 120 }).run();
    s.db.insert(matchExceptions).values(exception(s)).run();
    expect(s.db.select().from(matchExceptions).get()!.status).toBe("open");
  });

  it("enforces foreign keys", () => {
    const s = setup();
    expect(() => s.db.insert(grnLines).values({ id: randomUUID(), grnId: "nope", poLineId: s.lineId, received: 1 }).run()).toThrow();
    expect(() => s.db.insert(grnLines).values({ id: randomUUID(), grnId: s.grnId, poLineId: "nope", received: 1 }).run()).toThrow();
    expect(() => s.db.insert(matchExceptions).values(exception(s, { invoiceId: "nope" })).run()).toThrow();
  });

  it("enforces CHECK and UNIQUE constraints", () => {
    const s = setup();
    const gl = { grnId: s.grnId, poLineId: s.lineId };
    expect(() => s.db.insert(grnLines).values({ ...gl, id: randomUUID(), received: 0 }).run()).toThrow();
    s.db.insert(grnLines).values({ ...gl, id: randomUUID(), received: 1 }).run();
    expect(() => s.db.insert(grnLines).values({ ...gl, id: randomUUID(), received: 2 }).run()).toThrow(); // same line twice

    expect(() => s.db.insert(supplierInvoiceLines).values({ id: randomUUID(), invoiceId: s.invId, poLineId: s.lineId, quantity: -1, unitPriceMinor: 1 }).run()).toThrow();
    expect(() => s.db.insert(supplierInvoices).values({ id: randomUUID(), poId: s.poId, supplierDid: "did:key:z6MkS", invoiceNumber: "INV-1", currency: "ZAR", totalMinor: 1, issuedAt: "x", createdAt: "x" }).run()).toThrow(); // duplicate number

    expect(() => s.db.insert(matchExceptions).values(exception(s, { field: "colour" })).run()).toThrow();
    expect(() => s.db.insert(matchExceptions).values(exception(s, { status: "bogus" })).run()).toThrow();
    expect(() => s.db.insert(matchExceptions).values(exception(s, { status: "resolved" })).run()).toThrow(); // no resolvedAt
    expect(() => s.db.insert(matchExceptions).values(exception(s, { resolvedAt: "x" })).run()).toThrow(); // open + resolvedAt
    s.db.insert(matchExceptions).values(exception(s, { status: "resolved", resolvedAt: "y" })).run();
  });
});
