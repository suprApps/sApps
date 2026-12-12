// Supply chain rules: stock_short exceptions -> replenishment suggestions, backorders, GRN readiness
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { generateKeyPair, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { inventory, orderExceptions } from "../src/db/schema.js";
import {
  createSalesOrder, saveSalesOrder, confirmOrder, runOrderToCash, createPO, savePurchaseOrder, dispatchPurchaseOrder,
  ReplenishmentPolicySchema, PlanReplenishmentInputSchema, ReplenishmentSuggestionSchema, PlanReplenishmentResultSchema,
  BackorderSchema, CreateBackorderInputSchema, FulfilBackorderInputSchema,
  computeReplenishment, planReplenishment, createBackorder, fulfilBackorder, listBackorders, markBackordersReady,
  receiveGoodsForBackorders,
} from "../src/index.js";

const NOW = new Date("2026-12-01T10:00:00.000Z");
const AS_OF = "2026-12-03T08:00:00.000Z";
const SUPPLIER = publicKeyToDID(generateKeyPair().publicKey);
const BUYER = publicKeyToDID(generateKeyPair().publicKey);
const POLICY = { sku: "WIDGET", reorderPoint: 0, safetyStock: 0, minOrderQty: 1, leadTimeDays: 7 };

function setup(onHand = 0) {
  const db = createErpDb(":memory:");
  runMigrations(db);
  db.insert(inventory).values({ id: "inv-w", hubId: "shop", sku: "WIDGET", description: "W", qtyOnHand: onHand, unit: "ea", updatedAt: "x" }).run();
  return db;
}
type Db = ReturnType<typeof setup>;

function mkOrder(db: Db, quantity: number, over: { hubId?: string; sku?: string } = {}) {
  const order = createSalesOrder({
    id: randomUUID(), hubId: over.hubId ?? "shop", customerRef: "c", currency: "ZAR", now: NOW,
    lines: [{ id: randomUUID(), sku: over.sku ?? "WIDGET", description: "Widget", quantity, unitPriceMinor: 1_000 }],
  });
  saveSalesOrder(db, order);
  return order;
}
type Order = ReturnType<typeof mkOrder>;

const input = (o: Order) => ({
  orderId: o.id, vertical: "Reseller",
  dispatch: { dispatchedBy: BUYER, lines: [{ orderLineId: o.lines[0]!.id, quantity: o.lines[0]!.quantity }] },
  invoice: { invoiceNumber: `INV-${o.id}` },
  payment: { id: `pay-${o.id}`, reference: "R", currency: "ZAR", amountMinor: o.totalMinor, receivedAt: "2026-12-02T10:00:00.000Z" },
});
/** Run the order so it fails on stock and stores the stock_short exception. */
const shortRun = (db: Db, o: Order) => runOrderToCash(db, input(o), { now: NOW });

function mkPo(db: Db, quantity: number, open = true) {
  const lineId = randomUUID();
  const po = createPO({
    id: randomUUID(), hubId: "shop", supplierDid: SUPPLIER, currency: "ZAR", now: NOW,
    lines: [{ id: lineId, sku: "WIDGET", description: "Widget", quantity, unitPriceMinor: 500 }],
  });
  savePurchaseOrder(db, po);
  if (open) dispatchPurchaseOrder(db, po.id, { bus: { emit: () => {} }, fromHubDid: BUYER, vertical: "Reseller", now: NOW });
  return { po, lineId };
}
const grn = (poId: string, poLineId: string, received: number) => ({
  id: randomUUID(), poId, receivedBy: BUYER, receivedAt: "2026-12-05T08:00:00.000Z",
  lines: [{ id: randomUUID(), poLineId, received }],
});
const plan = (db: Db, policies: unknown[] = [POLICY]) => planReplenishment(db, { hubId: "shop", policies, asOf: AS_OF });
const suggestions = (db: Db, policies?: unknown[]) => {
  const r = plan(db, policies);
  if (!r.ok) throw new Error("plan failed");
  return r.suggestions;
};

describe("schemas", () => {
  it("policy: valid and invalid", () => {
    expect(ReplenishmentPolicySchema.safeParse(POLICY).success).toBe(true);
    for (const bad of [{ ...POLICY, minOrderQty: 0 }, { ...POLICY, safetyStock: -1 }, { ...POLICY, leadTimeDays: 1.5 }, { ...POLICY, sku: "" }, { ...POLICY, extra: 1 }]) {
      expect(ReplenishmentPolicySchema.safeParse(bad).success).toBe(false);
    }
  });

  it("plan input: valid and invalid", () => {
    expect(PlanReplenishmentInputSchema.safeParse({ hubId: "shop", policies: [POLICY], asOf: AS_OF }).success).toBe(true);
    expect(PlanReplenishmentInputSchema.safeParse({ hubId: "shop", policies: [] }).success).toBe(true);
    expect(PlanReplenishmentInputSchema.safeParse({ hubId: "", policies: [] }).success).toBe(false);
    expect(PlanReplenishmentInputSchema.safeParse({ hubId: "shop", policies: [POLICY, POLICY] }).success).toBe(false);
    expect(PlanReplenishmentInputSchema.safeParse({ hubId: "shop", policies: [], asOf: "yesterday" }).success).toBe(false);
  });

  it("suggestion and result: valid and invalid", () => {
    const s = {
      sku: "WIDGET", inventoryId: "inv-w", reason: "shortage", demand: 5, onHand: 0, reserved: 0, available: 0, incoming: 0,
      shortfall: 5, suggestedQty: 5, orderByDate: AS_OF, needByDate: AS_OF, orderIds: ["o1"],
    };
    expect(ReplenishmentSuggestionSchema.safeParse(s).success).toBe(true);
    expect(ReplenishmentSuggestionSchema.safeParse({ ...s, suggestedQty: 0 }).success).toBe(false);
    expect(ReplenishmentSuggestionSchema.safeParse({ ...s, reason: "because" }).success).toBe(false);
    expect(PlanReplenishmentResultSchema.safeParse({ ok: true, suggestions: [s], skipped: [{ sku: "X", reason: "no_policy" }] }).success).toBe(true);
    expect(PlanReplenishmentResultSchema.safeParse({ ok: true, suggestions: [], skipped: [{ sku: "X", reason: "other" }] }).success).toBe(false);
    expect(PlanReplenishmentResultSchema.safeParse({ ok: false, code: "invalid_input", errors: ["x"] }).success).toBe(true);
  });

  it("backorder and its inputs: valid and invalid", () => {
    const b = {
      id: "b1", orderId: "o1", orderLineId: "l1", hubId: "shop", sku: "WIDGET", inventoryId: "inv-w", quantity: 3,
      status: "open", createdAt: AS_OF, readyAt: null, readyByGrnId: null, fulfilledAt: null,
    };
    expect(BackorderSchema.safeParse(b).success).toBe(true);
    expect(BackorderSchema.safeParse({ ...b, status: "ready", readyAt: AS_OF, readyByGrnId: "g1" }).success).toBe(true);
    expect(BackorderSchema.safeParse({ ...b, status: "ready" }).success).toBe(false);
    expect(BackorderSchema.safeParse({ ...b, fulfilledAt: AS_OF }).success).toBe(false);
    expect(BackorderSchema.safeParse({ ...b, quantity: 0 }).success).toBe(false);
    expect(BackorderSchema.safeParse({ ...b, status: "gone" }).success).toBe(false);
    for (const s of [CreateBackorderInputSchema, FulfilBackorderInputSchema]) {
      expect(s.safeParse({ orderId: "o1" }).success).toBe(true);
      expect(s.safeParse({ orderId: "" }).success).toBe(false);
      expect(s.safeParse({ orderId: "o1", x: 1 }).success).toBe(false);
    }
  });
});

describe("shortfall maths", () => {
  const P = { reorderPoint: 0, safetyStock: 0, minOrderQty: 1 };
  it("demand minus available minus incoming", () => {
    expect(computeReplenishment({ demand: 10, available: 3, incoming: 0 }, P)).toEqual({ shortfall: 7, reason: "shortage", suggestedQty: 7 });
  });
  it("an incoming PO covers part of the shortfall", () => {
    expect(computeReplenishment({ demand: 10, available: 3, incoming: 4 }, P)).toEqual({ shortfall: 3, reason: "shortage", suggestedQty: 3 });
  });
  it("an incoming PO covers all of it: nothing to order", () => {
    expect(computeReplenishment({ demand: 10, available: 3, incoming: 7 }, P)).toEqual({ shortfall: 0, reason: undefined, suggestedQty: 0 });
  });
  it("safety stock adds to the suggestion, and alone it can trigger one", () => {
    expect(computeReplenishment({ demand: 10, available: 3, incoming: 0 }, { ...P, safetyStock: 5 }).suggestedQty).toBe(12);
    expect(computeReplenishment({ demand: 10, available: 3, incoming: 7 }, { ...P, safetyStock: 5 }))
      .toEqual({ shortfall: 0, reason: "reorder_point", suggestedQty: 5 });
  });
  it("reorder point triggers with no demand; the larger of reorder point and safety stock sets the target", () => {
    expect(computeReplenishment({ demand: 0, available: 8, incoming: 0 }, { ...P, reorderPoint: 10 })).toEqual({ shortfall: 0, reason: "reorder_point", suggestedQty: 2 });
    expect(computeReplenishment({ demand: 0, available: 10, incoming: 0 }, { ...P, reorderPoint: 10 }).reason).toBeUndefined();
    expect(computeReplenishment({ demand: 0, available: 8, incoming: 0 }, { ...P, reorderPoint: 10, safetyStock: 20 }).suggestedQty).toBe(12);
  });
  it("rounds up to the minimum order quantity", () => {
    expect(computeReplenishment({ demand: 7, available: 0, incoming: 0 }, { ...P, minOrderQty: 5 }).suggestedQty).toBe(10);
    expect(computeReplenishment({ demand: 10, available: 0, incoming: 0 }, { ...P, minOrderQty: 5 }).suggestedQty).toBe(10);
    expect(computeReplenishment({ demand: 1, available: 0, incoming: 0 }, { ...P, minOrderQty: 25 }).suggestedQty).toBe(25);
    expect(computeReplenishment({ demand: 0.3, available: 0, incoming: 0 }, { ...P, minOrderQty: 0.1 }).suggestedQty).toBeCloseTo(0.3);
  });
});

describe("planReplenishment", () => {
  it("suggests the shortfall of a short order, with need-by date and the order ids", () => {
    const db = setup(4);
    const o = mkOrder(db, 10);
    expect(shortRun(db, o)).toMatchObject({ ok: false, code: "stock_short" });
    const r = plan(db);
    expect(PlanReplenishmentResultSchema.safeParse(r).success).toBe(true);
    expect(r).toEqual({
      ok: true, skipped: [],
      suggestions: [{
        sku: "WIDGET", inventoryId: "inv-w", reason: "shortage", demand: 10, onHand: 4, reserved: 0, available: 4, incoming: 0,
        shortfall: 6, suggestedQty: 6, orderByDate: AS_OF, needByDate: "2026-12-10T08:00:00.000Z", orderIds: [o.id],
      }],
    });
  });

  it("adds up several short orders, and reservations held by others lower available", () => {
    const db = setup(10);
    const holder = mkOrder(db, 6);
    confirmOrder(db, holder.id, { vertical: "Reseller", now: NOW });
    const a = mkOrder(db, 5);
    const b = mkOrder(db, 6);
    shortRun(db, a); shortRun(db, b);
    const [s] = suggestions(db);
    expect(s).toMatchObject({ demand: 11, reserved: 6, available: 4, shortfall: 7, suggestedQty: 7, orderIds: [a.id, b.id].sort() });
  });

  it("an open PO covers part; a part-received PO counts only what is left; a draft PO counts for nothing", () => {
    const db = setup(0);
    shortRun(db, mkOrder(db, 10));
    mkPo(db, 99, false);
    expect(suggestions(db)[0]).toMatchObject({ incoming: 0, suggestedQty: 10 });
    const { po, lineId } = mkPo(db, 6);
    expect(suggestions(db)[0]).toMatchObject({ incoming: 6, shortfall: 4, suggestedQty: 4 });
    const got = receiveGoodsForBackorders(db, grn(po.id, lineId, 2), { newId: randomUUID, now: NOW });
    expect(got.ok).toBe(true);
    expect(suggestions(db)[0]).toMatchObject({ onHand: 2, available: 2, incoming: 4, shortfall: 4, suggestedQty: 4 });
  });

  it("applies safety stock and MOQ from the policy", () => {
    const db = setup(0);
    shortRun(db, mkOrder(db, 7));
    expect(suggestions(db, [{ ...POLICY, safetyStock: 3, minOrderQty: 4 }])[0]).toMatchObject({ shortfall: 7, suggestedQty: 12 });
  });

  it("a covered order produces no suggestion; a resolved exception or another Hub's order is ignored", () => {
    const db = setup(0);
    const o = mkOrder(db, 5);
    shortRun(db, o);
    mkPo(db, 5);
    expect(suggestions(db)).toEqual([]);
    const db2 = setup(0);
    const o2 = mkOrder(db2, 5);
    shortRun(db2, o2);
    db2.update(orderExceptions).set({ status: "resolved", resolvedAt: AS_OF, resolvedBy: "x" }).run();
    expect(suggestions(db2)).toEqual([]);
    const db3 = setup(0);
    shortRun(db3, mkOrder(db3, 5));
    expect(planReplenishment(db3, { hubId: "other", policies: [POLICY], asOf: AS_OF })).toMatchObject({ ok: true, suggestions: [] });
  });

  it("an item below its reorder point is suggested with no order demand", () => {
    const db = setup(3);
    const [s] = suggestions(db, [{ ...POLICY, reorderPoint: 10, minOrderQty: 6 }]);
    expect(s).toMatchObject({ reason: "reorder_point", demand: 0, shortfall: 0, suggestedQty: 12, orderIds: [] });
  });

  it("skips an item with no policy or no inventory item", () => {
    const db = setup(0);
    db.insert(inventory).values({ id: "inv-g", hubId: "shop", sku: "GADGET", description: "G", qtyOnHand: 0, unit: "ea", updatedAt: "x" }).run();
    shortRun(db, mkOrder(db, 2, { sku: "GADGET" }));
    expect(plan(db, [{ ...POLICY, sku: "GHOST" }])).toEqual({
      ok: true, suggestions: [],
      skipped: [{ sku: "GADGET", reason: "no_policy" }, { sku: "GHOST", reason: "no_inventory_item" }],
    });
  });

  it("returns errors, never throws, on a bad input; asOf defaults to now", () => {
    const db = setup(0);
    expect(planReplenishment(db, null)).toMatchObject({ ok: false, code: "invalid_input" });
    const r = planReplenishment(db, { hubId: "shop", policies: [POLICY, POLICY] });
    expect(r).toMatchObject({ ok: false, errors: [expect.stringContaining("policies")] });
    expect(planReplenishment(db, { hubId: "shop", policies: [] })).toEqual({ ok: true, suggestions: [], skipped: [] });
    const now = planReplenishment(db, { hubId: "shop", policies: [{ ...POLICY, reorderPoint: 1 }] });
    expect(now.ok && now.suggestions[0]!.orderByDate > "2026-12-12").toBe(true);
  });

  it("creates no purchase order", () => {
    const db = setup(0);
    shortRun(db, mkOrder(db, 5));
    suggestions(db);
    expect(db.$client.prepare("select count(*) as n from purchase_orders").get()).toEqual({ n: 0 });
    db.$client.close();
  });
});

describe("backorders", () => {
  it("creates one per short line, and a repeat creates nothing", () => {
    const db = setup(2);
    const o = mkOrder(db, 5);
    const r = createBackorder(db, { orderId: o.id }, { now: NOW });
    expect(r).toMatchObject({ ok: true, existing: [], created: [{ orderId: o.id, orderLineId: o.lines[0]!.id, sku: "WIDGET", quantity: 5, status: "open", readyAt: null }] });
    const again = createBackorder(db, { orderId: o.id });
    expect(again).toMatchObject({ ok: true, created: [], existing: [{ orderLineId: o.lines[0]!.id }] });
    expect(listBackorders(db)).toHaveLength(1);
  });

  it("fails with a code for bad input, unknown order, a non-draft order and an order that is not short", () => {
    const db = setup(10);
    const ok = mkOrder(db, 5);
    expect(createBackorder(db, {})).toMatchObject({ ok: false, code: "invalid_input" });
    expect(createBackorder(db, { orderId: "nope" })).toMatchObject({ ok: false, code: "order_not_found" });
    expect(createBackorder(db, { orderId: ok.id })).toMatchObject({ ok: false, code: "not_short" });
    confirmOrder(db, ok.id, { vertical: "Reseller", now: NOW });
    expect(createBackorder(db, { orderId: ok.id })).toMatchObject({ ok: false, code: "order_not_draft" });
  });

  it("an order line with no inventory item is not backordered; a held stock counts against it", () => {
    const db = setup(10);
    const holder = mkOrder(db, 8);
    confirmOrder(db, holder.id, { vertical: "Reseller", now: NOW });
    const o = mkOrder(db, 5);
    expect(createBackorder(db, { orderId: o.id })).toMatchObject({ ok: true, created: [{ quantity: 5 }] });
    const svc = mkOrder(db, 1, { sku: "SERVICE" });
    expect(createBackorder(db, { orderId: svc.id })).toMatchObject({ ok: false, code: "not_short" });
  });

  it("GRN arrival marks backorders ready in order while stock lasts; a short receipt keeps them open", () => {
    const db = setup(0);
    const first = mkOrder(db, 4);
    const second = mkOrder(db, 4);
    createBackorder(db, { orderId: first.id }, { now: new Date("2026-12-01T10:00:00.000Z") });
    createBackorder(db, { orderId: second.id }, { now: new Date("2026-12-01T11:00:00.000Z") });
    const { po, lineId } = mkPo(db, 20);

    const r1 = receiveGoodsForBackorders(db, grn(po.id, lineId, 3), { newId: randomUUID, now: NOW });
    expect(r1).toMatchObject({ ok: true, ready: [] });
    expect(listBackorders(db, { status: "open" })).toHaveLength(2);

    const r2 = receiveGoodsForBackorders(db, grn(po.id, lineId, 4), { newId: randomUUID, now: NOW });
    if (!r2.ok) throw new Error("receipt failed");
    expect(r2.ready.map((b) => b.orderId)).toEqual([first.id]);
    expect(r2.ready[0]).toMatchObject({ status: "ready", readyByGrnId: r2.grnId });
    expect(listBackorders(db, { status: "open" }).map((b) => b.orderId)).toEqual([second.id]);

    const r3 = receiveGoodsForBackorders(db, grn(po.id, lineId, 1), { newId: randomUUID, now: NOW });
    expect(r3).toMatchObject({ ok: true, ready: [{ orderId: second.id }] });
    expect(markBackordersReady(db, "shop")).toEqual([]);
    expect(listBackorders(db, { hubId: "shop", orderId: first.id })).toHaveLength(1);
  });

  it("a rejected receipt returns an error and changes nothing", () => {
    const db = setup(0);
    const o = mkOrder(db, 4);
    createBackorder(db, { orderId: o.id });
    const { po, lineId } = mkPo(db, 5);
    expect(receiveGoodsForBackorders(db, grn(po.id, lineId, 99), { newId: randomUUID })).toMatchObject({ ok: false, code: "receipt_failed" });
    expect(receiveGoodsForBackorders(db, { poId: "nope" }, { newId: randomUUID })).toMatchObject({ ok: false, code: "receipt_failed" });
    expect(listBackorders(db, { status: "open" })).toHaveLength(1);
  });

  it("fulfil: only a confirmed order, only ready backorders", () => {
    const db = setup(0);
    const o = mkOrder(db, 4);
    createBackorder(db, { orderId: o.id });
    expect(fulfilBackorder(db, {})).toMatchObject({ ok: false, code: "invalid_input" });
    expect(fulfilBackorder(db, { orderId: "nope" })).toMatchObject({ ok: false, code: "order_not_found" });
    expect(fulfilBackorder(db, { orderId: o.id })).toMatchObject({ ok: false, code: "not_confirmed" });
    db.$client.prepare("update sales_orders set status = 'confirmed' where id = ?").run(o.id);
    expect(fulfilBackorder(db, { orderId: o.id })).toMatchObject({ ok: false, code: "nothing_ready" });
  });
});

describe("end to end: short order -> suggestion -> GRN -> backorder ready -> order confirms", () => {
  it("runs", () => {
    const db = setup(3);
    const o = mkOrder(db, 10);

    // 1. The order is short: confirm fails, the exception is stored, the order stays a draft.
    expect(runOrderToCash(db, input(o), { now: NOW })).toMatchObject({ ok: false, failedStep: "confirm", code: "stock_short" });

    // 2. The rule layer suggests what to buy (nothing is bought) and holds a backorder for the line.
    const [s] = suggestions(db, [{ ...POLICY, minOrderQty: 5 }]);
    expect(s).toMatchObject({ sku: "WIDGET", shortfall: 7, suggestedQty: 10, needByDate: "2026-12-10T08:00:00.000Z", orderIds: [o.id] });
    expect(createBackorder(db, { orderId: o.id }, { now: NOW })).toMatchObject({ ok: true, created: [{ status: "open", quantity: 10 }] });

    // 3. The buyer places the suggested PO (by hand). Goods arrive: the backorder is ready.
    const { po, lineId } = mkPo(db, s!.suggestedQty);
    expect(suggestions(db, [{ ...POLICY, minOrderQty: 5 }])).toEqual([]);
    const got = receiveGoodsForBackorders(db, grn(po.id, lineId, 10), { newId: randomUUID, now: NOW });
    expect(got).toMatchObject({ ok: true, poStatus: "received", ready: [{ orderId: o.id, status: "ready" }] });

    // 4. Re-running the same call confirms, dispatches, invoices and takes payment; the backorder closes.
    const rerun = runOrderToCash(db, input(o), { now: NOW });
    expect(rerun).toMatchObject({ ok: true, orderStatus: "paid" });
    expect(fulfilBackorder(db, { orderId: o.id }, { now: NOW })).toMatchObject({ ok: true, fulfilled: [{ status: "fulfilled", fulfilledAt: NOW.toISOString() }] });
    expect(db.select().from(orderExceptions).all()).toEqual([expect.objectContaining({ state: "stock_short", status: "resolved" })]);
  });
});
