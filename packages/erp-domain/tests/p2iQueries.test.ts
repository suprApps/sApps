import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { inventory, productionPlans } from "../src/db/schema.js";
import { listInventoryLevels, saveProductionPlan } from "../src/plan-to-inventory/queries.js";
import { createProductionPlan } from "../src/plan-to-inventory/rules.js";
import { saveBom, BomNotFound } from "../src/bom/store.js";

function db() {
  const d = createErpDb(":memory:");
  runMigrations(d);
  return d;
}

describe("listInventoryLevels", () => {
  it("returns only public fields, sorted by SKU, optionally filtered", () => {
    const d = db();
    for (const sku of ["B", "A"]) {
      d.insert(inventory).values({ id: randomUUID(), hubId: "h", sku, description: sku, qtyOnHand: 2, unit: "kg", lotTracked: true, updatedAt: "2026-12-01T00:00:00.000Z" }).run();
    }
    const all = listInventoryLevels(d);
    expect(all.map((i) => i.sku)).toEqual(["A", "B"]);
    expect(Object.keys(all[0]!).sort()).toEqual(["description", "id", "qtyOnHand", "sku", "unit", "updatedAt"]);
    expect(listInventoryLevels(d, ["B"]).map((i) => i.sku)).toEqual(["B"]);
    expect(listInventoryLevels(d, []).length).toBe(2);
    expect(listInventoryLevels(d, ["nope"])).toEqual([]);
  });
});

describe("saveProductionPlan", () => {
  it("stores a draft plan for an existing BOM", () => {
    const d = db();
    const bomId = randomUUID();
    saveBom(d, { bomId, hubId: "h", name: "X", variant: "Standard", version: 1, createdAt: "2026-11-01T00:00:00.000Z", root: { nodeId: randomUUID(), componentId: "X", quantity: 1, unit: "ea", children: [] } });
    const plan = createProductionPlan({ planId: randomUUID(), hubId: "h", bomId, targetQty: 5, unit: "ea", scheduledAt: "2026-12-05T00:00:00.000Z" });
    expect(saveProductionPlan(d, plan, new Date("2026-12-01T00:00:00.000Z"))).toEqual(plan);
    expect(d.select().from(productionPlans).get()).toMatchObject({ planId: plan.planId, status: "draft", createdAt: "2026-12-01T00:00:00.000Z" });
  });

  it("refuses a plan for a missing BOM, and bad input", () => {
    const d = db();
    const plan = createProductionPlan({ planId: randomUUID(), hubId: "h", bomId: randomUUID(), targetQty: 5, unit: "ea", scheduledAt: "2026-12-05T00:00:00.000Z" });
    expect(() => saveProductionPlan(d, plan)).toThrow(BomNotFound);
    expect(() => saveProductionPlan(d, { ...plan, targetQty: -1 })).toThrow();
  });
});
