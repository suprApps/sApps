// TASK-UI-020 "Execute plan": start a plan, see what it needs, run it.
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { crdtChanges, inventory, inventoryTransactions, lots, productionPlans } from "../src/db/schema.js";
import { createSalesOrder } from "../src/order-to-cash/rules.js";
import { saveSalesOrder, confirmOrder } from "../src/order-to-cash/service.js";
import { saveBom } from "../src/bom/store.js";
import type { BOMNode } from "../src/bom/schemas.js";
import { saveProductionPlan } from "../src/plan-to-inventory/queries.js";
import {
  bomComponents, planRequirements, startProductionPlan, executeProductionPlan, PlanNotFound, PlanStateError, PlanNotReady,
} from "../src/plan-to-inventory/execution.js";

const NOW = new Date("2026-12-05T09:00:00.000Z");
const ACTOR = "did:key:z6MkOwner";
const node = (componentId: string, quantity: number, children: BOMNode[] = []): BOMNode => ({
  nodeId: randomUUID(), componentId, quantity, unit: "ea", children,
});

/** CHAIR (makes 2 per batch) = FRAME (sub-assembly: 2 x LEG, 1 x SCREW x 4) + SEAT x 2 + SCREW x 2. */
const chairTree = () =>
  node("CHAIR", 2, [node("FRAME", 1, [node("LEG", 8), node("SCREW", 4)]), node("SEAT", 2), node("SCREW", 2)]);

function setup(stock: Record<string, number>, opts: { lotTracked?: string[]; root?: BOMNode } = {}) {
  const db = createErpDb(":memory:");
  runMigrations(db);
  for (const [sku, qty] of Object.entries(stock)) {
    db.insert(inventory).values({
      id: `inv-${sku}`, hubId: "h1", sku, description: `${sku} desc`, qtyOnHand: qty, unit: "ea",
      lotTracked: opts.lotTracked?.includes(sku) ?? false, updatedAt: "x",
    }).run();
  }
  const bomId = randomUUID();
  saveBom(db, { bomId, hubId: "h1", name: "Chair", variant: "Standard", version: 1, createdAt: NOW.toISOString(), root: opts.root ?? chairTree() });
  const planId = randomUUID();
  saveProductionPlan(db, { planId, hubId: "h1", bomId, targetQty: 10, unit: "ea", scheduledAt: NOW.toISOString(), status: "draft" }, NOW);
  return { db, planId, bomId };
}
const onHand = (db: ReturnType<typeof setup>["db"], sku: string) => db.select().from(inventory).where(eq(inventory.sku, sku)).get()!.qtyOnHand;
const statusOf = (db: ReturnType<typeof setup>["db"], id: string) => db.select().from(productionPlans).where(eq(productionPlans.planId, id)).get()!.status;
const run = (db: ReturnType<typeof setup>["db"], planId: string) => executeProductionPlan(db, planId, { actorDid: ACTOR, newId: randomUUID, now: NOW });

describe("bomComponents", () => {
  it("takes leaves, multiplies down the path, divides by the batch size, sums repeated SKUs", () => {
    expect(bomComponents(chairTree())).toEqual([
      { sku: "LEG", qtyPerUnit: 4 }, // 1 x 8 / 2
      { sku: "SCREW", qtyPerUnit: 3 }, // (1 x 4 + 2) / 2
      { sku: "SEAT", qtyPerUnit: 1 }, // 2 / 2
    ]);
  });
  it("a BOM with only a root takes nothing (a harvest)", () => {
    expect(bomComponents(node("MAIZE", 1))).toEqual([]);
  });
});

describe("startProductionPlan", () => {
  it("draft -> active once; unknown plan is PlanNotFound", () => {
    const { db, planId } = setup({});
    expect(startProductionPlan(db, planId, NOW)).toEqual({ planId, status: "active" });
    expect(statusOf(db, planId)).toBe("active");
    expect(() => startProductionPlan(db, planId, NOW)).toThrow(PlanStateError);
    expect(() => startProductionPlan(db, randomUUID(), NOW)).toThrow(PlanNotFound);
  });
});

describe("planRequirements", () => {
  it("lists what the plan takes and makes; a draft plan is not ready even with stock", () => {
    const { db, planId } = setup({ CHAIR: 0, LEG: 100, SCREW: 100, SEAT: 100 });
    const r = planRequirements(db, planId);
    expect(r.output).toEqual({ sku: "CHAIR", description: "CHAIR desc", quantity: 10, unit: "ea", lotTracked: false });
    expect(r.components.map((c) => [c.sku, c.required, c.available])).toEqual([["LEG", 40, 100], ["SCREW", 30, 100], ["SEAT", 10, 100]]);
    expect(r.problems).toEqual([]);
    expect(r.ready).toBe(false);
    startProductionPlan(db, planId, NOW);
    expect(planRequirements(db, planId).ready).toBe(true);
  });

  it("names every problem: no finished item, an unstocked part, a short part; held stock does not count", () => {
    const { db, planId } = setup({ LEG: 100, SEAT: 12 });
    const order = createSalesOrder({
      id: randomUUID(), hubId: "h1", customerRef: "c", currency: "ZAR", now: NOW,
      lines: [{ id: randomUUID(), sku: "SEAT", description: "Seat", quantity: 5, unitPriceMinor: 100 }],
    });
    saveSalesOrder(db, order);
    confirmOrder(db, order.id, { vertical: "Manufacturer", now: NOW }); // holds 5 seats
    startProductionPlan(db, planId, NOW);
    const r = planRequirements(db, planId);
    expect(r.ready).toBe(false);
    expect(r.problems).toEqual([
      { kind: "no-output-item", sku: "CHAIR" },
      { kind: "not-stocked", sku: "SCREW" },
      { kind: "short", sku: "SEAT", required: 10, available: 7 },
    ]);
  });
});

describe("executeProductionPlan", () => {
  it("issues every part, receives the finished goods, completes the plan, all in one go", () => {
    const { db, planId } = setup({ CHAIR: 3, LEG: 100, SCREW: 100, SEAT: 100 });
    startProductionPlan(db, planId, NOW);
    const r = run(db, planId);
    expect(r).toMatchObject({ planId, status: "completed", lotId: null });
    expect(r.transactionIds).toHaveLength(4);
    expect([onHand(db, "LEG"), onHand(db, "SCREW"), onHand(db, "SEAT"), onHand(db, "CHAIR")]).toEqual([60, 70, 90, 13]);
    expect(statusOf(db, planId)).toBe("completed");
    const rows = db.select().from(inventoryTransactions).all();
    expect(rows.every((t) => t.reason === "production" && t.sourceRef === planId && t.actorDid === ACTOR)).toBe(true);
    expect(db.select().from(crdtChanges).all()).toHaveLength(4); // replicated like any stock movement
    expect(() => run(db, planId)).toThrow(PlanStateError); // not twice
  });

  it("a lot-tracked finished item gets a new lot for the batch", () => {
    const { db, planId } = setup({ CHAIR: 0, LEG: 100, SCREW: 100, SEAT: 100 }, { lotTracked: ["CHAIR"] });
    startProductionPlan(db, planId, NOW);
    const r = run(db, planId);
    expect(r.lotId).not.toBeNull();
    expect(db.select().from(lots).get()).toMatchObject({ lotId: r.lotId, inventoryId: "inv-CHAIR", quantity: 10, producedAt: NOW.toISOString() });
    const receipt = db.select().from(inventoryTransactions).where(eq(inventoryTransactions.inventoryId, "inv-CHAIR")).get()!;
    expect(receipt.lotId).toBe(r.lotId);
  });

  it("refuses a draft plan and a plan that is not ready; nothing changes", () => {
    const { db, planId } = setup({ CHAIR: 0, LEG: 1, SCREW: 100, SEAT: 100 });
    expect(() => run(db, planId)).toThrow(PlanStateError);
    startProductionPlan(db, planId, NOW);
    let error: unknown;
    try { run(db, planId); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(PlanNotReady);
    expect((error as PlanNotReady).problems).toEqual([{ kind: "short", sku: "LEG", required: 40, available: 1 }]);
    expect(onHand(db, "LEG")).toBe(1);
    expect(statusOf(db, planId)).toBe("active");
    expect(db.select().from(inventoryTransactions).all()).toHaveLength(0);
  });

  it("a harvest (root only) just receives the goods", () => {
    const { db, planId } = setup({ MAIZE: 5 }, { root: node("MAIZE", 1) });
    startProductionPlan(db, planId, NOW);
    expect(run(db, planId).transactionIds).toHaveLength(1);
    expect(onHand(db, "MAIZE")).toBe(15);
  });
});
