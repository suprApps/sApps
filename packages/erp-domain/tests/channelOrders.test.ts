// Channel order contract: schema, accept as draft order, idempotency on (channel, externalRef)
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { inventory, salesOrders } from "../src/db/schema.js";
import {
  acceptChannelOrder, ChannelOrderSchema, createSalesOrder, loadSalesOrder, runOrderToCash, saveSalesOrder,
} from "../src/index.js";

const RECEIVED = "2026-12-02T10:00:00.000Z";
const mk = (over: Record<string, unknown> = {}) => ({
  channel: { id: "shop-za", kind: "web" }, externalRef: "WEB-1001", hubId: "shop",
  customer: { ref: "cust-1" }, currency: "ZAR", receivedAt: RECEIVED,
  lines: [{ sku: "WIDGET", quantity: 2, unitPriceMinor: 2_500 }, { sku: "GADGET", description: "Gadget", quantity: 1, unitPriceMinor: 500 }],
  ...over,
});

function setup() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  return db;
}
const count = (db: ReturnType<typeof setup>) => db.select().from(salesOrders).all().length;

describe("ChannelOrderSchema", () => {
  it("parses a valid channel order", () => {
    expect(ChannelOrderSchema.safeParse(mk()).success).toBe(true);
    expect(ChannelOrderSchema.safeParse(mk({ customer: { ref: "c", did: "did:key:z6MkAbcdef" } })).success).toBe(true);
  });
  it.each([
    ["unknown top-level key", mk({ extra: 1 })],
    ["unknown line key", mk({ lines: [{ sku: "A", quantity: 1, unitPriceMinor: 1, discount: 5 }] })],
    ["bad channel kind", mk({ channel: { id: "x", kind: "fax" } })],
    ["zero quantity", mk({ lines: [{ sku: "A", quantity: 0, unitPriceMinor: 1 }] })],
    ["negative quantity", mk({ lines: [{ sku: "A", quantity: -1, unitPriceMinor: 1 }] })],
    ["fractional price", mk({ lines: [{ sku: "A", quantity: 1, unitPriceMinor: 1.5 }] })],
    ["no lines", mk({ lines: [] })],
    ["empty externalRef", mk({ externalRef: "" })],
    ["bad currency", mk({ currency: "rand" })],
    ["bad receivedAt", mk({ receivedAt: "yesterday" })],
    ["line with neither sku nor itemId", mk({ lines: [{ quantity: 1, unitPriceMinor: 1 }] })],
    ["line with both sku and itemId", mk({ lines: [{ sku: "A", itemId: "i", quantity: 1, unitPriceMinor: 1 }] })],
  ])("rejects %s", (_n, v) => {
    expect(ChannelOrderSchema.safeParse(v).success).toBe(false);
  });
});

describe("acceptChannelOrder", () => {
  it("creates a draft order with channel and externalRef stored", () => {
    const db = setup();
    const r = acceptChannelOrder(db, mk());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.created).toBe(true);
    const stored = loadSalesOrder(db, r.orderId);
    expect(stored).toMatchObject({
      status: "draft", channel: "shop-za", channelKind: "web", externalRef: "WEB-1001", hubId: "shop",
      customerRef: "cust-1", currency: "ZAR", totalMinor: 5_500, createdAt: RECEIVED,
    });
    expect(stored.lines.map((l) => [l.sku, l.description, l.quantity])).toEqual([["WIDGET", "WIDGET", 2], ["GADGET", "Gadget", 1]]);
    const row = db.select().from(salesOrders).where(eq(salesOrders.id, r.orderId)).get()!;
    expect([row.channel, row.channelKind, row.externalRef]).toEqual(["shop-za", "web", "WEB-1001"]);
  });

  it("keeps the customer Hub did", () => {
    const db = setup();
    const r = acceptChannelOrder(db, mk({ customer: { ref: "c", did: "did:key:z6MkAbcdef" } }));
    expect(r.ok && loadSalesOrder(db, r.orderId).customerDid).toBe("did:key:z6MkAbcdef");
  });

  it("returns invalid_input and stores nothing for bad data", () => {
    const db = setup();
    const r = acceptChannelOrder(db, mk({ lines: [{ sku: "A", quantity: 0, unitPriceMinor: 1 }] }));
    expect(r).toMatchObject({ ok: false, code: "invalid_input" });
    expect(acceptChannelOrder(db, null)).toMatchObject({ ok: false, code: "invalid_input" });
    expect(count(db)).toBe(0);
  });

  it("a repeated externalRef creates no second order and returns the same order id", () => {
    const db = setup();
    const a = acceptChannelOrder(db, mk());
    const b = acceptChannelOrder(db, mk({ lines: [{ sku: "OTHER", quantity: 9, unitPriceMinor: 1 }] }));
    expect(a).toMatchObject({ ok: true, created: true });
    expect(b).toMatchObject({ ok: true, created: false });
    expect(a.ok && b.ok && a.orderId === b.orderId).toBe(true);
    expect(b.ok && b.order.totalMinor).toBe(5_500); // the stored order, not the new payload
    expect(count(db)).toBe(1);
  });

  it("the same externalRef on a different channel is a separate order", () => {
    const db = setup();
    const a = acceptChannelOrder(db, mk());
    const b = acceptChannelOrder(db, mk({ channel: { id: "market-1", kind: "marketplace" } }));
    expect(a.ok && b.ok && a.orderId !== b.orderId && b.created).toBe(true);
    expect(count(db)).toBe(2);
  });

  it("a concurrent double submit creates one order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chan-"));
    const file = join(dir, "erp.db");
    const dbA = createErpDb(file);
    runMigrations(dbA);
    const dbB = createErpDb(file);
    try {
      const [a, b] = await Promise.all([
        Promise.resolve().then(() => acceptChannelOrder(dbA, mk())),
        Promise.resolve().then(() => acceptChannelOrder(dbB, mk())),
      ]);
      expect(a.ok && b.ok && a.orderId === b.orderId).toBe(true);
      expect([a, b].filter((r) => r.ok && r.created)).toHaveLength(1);
      expect(count(dbA)).toBe(1);
    } finally {
      dbA.$client.close();
      dbB.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a duplicate that wins the race after the first check loses at the unique index", () => {
    const db = setup();
    let winner = "";
    let n = 0;
    // newId runs after the existing-order check: a competing submit stores its order right then.
    const newId = () => {
      if (n++ === 0) {
        const r = acceptChannelOrder(db, mk());
        winner = r.ok ? r.orderId : "";
      }
      return randomUUID();
    };
    const r = acceptChannelOrder(db, mk(), { newId });
    expect(winner).not.toBe("");
    expect(r).toMatchObject({ ok: true, created: false, orderId: winner });
    expect(count(db)).toBe(1);
  });

  it("reports accept_failed when the store fails for another reason", () => {
    const db = setup();
    const r = acceptChannelOrder(db, mk(), { newId: () => "not-a-uuid" });
    expect(r).toMatchObject({ ok: false, code: "accept_failed" });
    expect(count(db)).toBe(0);
    const t = acceptChannelOrder(db, mk(), { newId: () => { throw "boom"; } });
    expect(t).toMatchObject({ ok: false, code: "accept_failed", errors: ["boom"] });
  });

  it("resolves itemId to the inventory sku and rejects an unknown itemId", () => {
    const db = setup();
    db.insert(inventory).values({ id: "inv-1", hubId: "shop", sku: "WIDGET", description: "Widget", qtyOnHand: 5, unit: "ea", updatedAt: "x" }).run();
    const ok = acceptChannelOrder(db, mk({ lines: [{ itemId: "inv-1", quantity: 1, unitPriceMinor: 100 }] }));
    expect(ok.ok && ok.order.lines[0]?.sku).toBe("WIDGET");
    const bad = acceptChannelOrder(db, mk({ externalRef: "WEB-2", lines: [{ itemId: "nope", quantity: 1, unitPriceMinor: 100 }] }));
    expect(bad).toMatchObject({ ok: false, code: "unknown_item" });
    expect(count(db)).toBe(1);
  });

  it("knownSkusOnly rejects a sku with no inventory item; services pass by default", () => {
    const db = setup();
    db.insert(inventory).values({ id: "inv-1", hubId: "shop", sku: "WIDGET", description: "Widget", qtyOnHand: 5, unit: "ea", updatedAt: "x" }).run();
    const line = (sku: string) => ({ lines: [{ sku, quantity: 1, unitPriceMinor: 100 }] });
    expect(acceptChannelOrder(db, mk(line("WIDGET")), { knownSkusOnly: true })).toMatchObject({ ok: true });
    expect(acceptChannelOrder(db, mk({ externalRef: "B", ...line("SERVICE") }), { knownSkusOnly: true }))
      .toMatchObject({ ok: false, code: "unknown_item", errors: ["unknown item: sku SERVICE"] });
    expect(acceptChannelOrder(db, mk({ externalRef: "C", ...line("SERVICE") }))).toMatchObject({ ok: true });
  });

  it("a channel order runs through order-to-cash by its order id", () => {
    const db = setup();
    db.insert(inventory).values({ id: "inv-1", hubId: "shop", sku: "WIDGET", description: "Widget", qtyOnHand: 5, unit: "ea", updatedAt: "x" }).run();
    const r = acceptChannelOrder(db, mk({ lines: [{ sku: "WIDGET", quantity: 2, unitPriceMinor: 500 }] }));
    if (!r.ok) throw new Error("accept failed");
    const out = runOrderToCash(db, {
      orderId: r.orderId, vertical: "Reseller",
      dispatch: { dispatchedBy: "did:key:z6MkActor", lines: [{ orderLineId: r.order.lines[0]!.id, quantity: 2 }] },
      invoice: { invoiceNumber: "INV-C1" },
      payment: { id: "pay-1", reference: "REF-1", currency: "ZAR", amountMinor: 1_000, receivedAt: RECEIVED },
    }, { now: new Date(RECEIVED) });
    expect(out).toMatchObject({ ok: true, orderStatus: "paid" });
  });
});

describe("sales order channel fields", () => {
  const base = { id: randomUUID(), hubId: "shop", customerRef: "c", currency: "ZAR", now: new Date(RECEIVED), lines: [{ id: randomUUID(), sku: "A", description: "A", quantity: 1, unitPriceMinor: 1 }] };
  it("channel and externalRef go together; an order without them still works", () => {
    expect(() => createSalesOrder({ ...base, channel: "c" })).toThrow();
    expect(() => createSalesOrder({ ...base, externalRef: "r" })).toThrow();
    expect(() => createSalesOrder({ ...base, channelKind: "web" })).toThrow();
    const db = setup();
    const plain = saveSalesOrder(db, createSalesOrder(base));
    expect(loadSalesOrder(db, plain.id)).not.toHaveProperty("channel");
  });
  it("the unique index rejects a second order with the same pair but allows many without one", () => {
    const db = setup();
    const withRef = () => createSalesOrder({ ...base, id: randomUUID(), lines: [{ ...base.lines[0]!, id: randomUUID() }], channel: "c", externalRef: "r" });
    saveSalesOrder(db, withRef());
    expect(() => saveSalesOrder(db, withRef())).toThrow(/UNIQUE/);
    saveSalesOrder(db, createSalesOrder({ ...base, id: randomUUID(), lines: [{ ...base.lines[0]!, id: randomUUID() }] }));
    saveSalesOrder(db, createSalesOrder({ ...base, id: randomUUID(), lines: [{ ...base.lines[0]!, id: randomUUID() }] }));
    expect(count(db)).toBe(3);
  });
});
