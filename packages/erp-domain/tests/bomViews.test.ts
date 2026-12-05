// TASK-UI-021 (domain side): BOM list and costed tree.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { saveBom } from "../src/bom/store.js";
import { getBomView, listBoms } from "../src/bom/views.js";

const node = (componentId: string, extra: Record<string, unknown> = {}, children: unknown[] = []) => ({ nodeId: randomUUID(), componentId, quantity: 1, unit: "ea", children, ...extra });

function setup() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  const add = (name: string, variant: string, root: unknown, createdAt: string) => {
    const bomId = randomUUID();
    saveBom(db, { bomId, hubId: "h", name, variant, version: 1, createdAt, root });
    return bomId;
  };
  return { db, add };
}

describe("listBoms", () => {
  it("lists BOMs newest first with their node count", () => {
    const { db, add } = setup();
    const older = add("Chair", "Standard", node("CHAIR", {}, [node("LEG", { quantity: 4, unitCost: 25 })]), "2026-11-01T00:00:00.000Z");
    const newer = add("Soup", "Recipe", node("SOUP", { portionCount: 4 }), "2026-11-05T00:00:00.000Z");
    expect(listBoms(db).map((b) => [b.bomId, b.nodeCount])).toEqual([[newer, 1], [older, 2]]);
    expect(listBoms(db, { limit: 1 })).toHaveLength(1);
    expect(() => listBoms(db, { limit: 0 })).toThrow();
  });
});

describe("getBomView", () => {
  it("Standard: a costed tree with the total", () => {
    const { db, add } = setup();
    const id = add("Chair", "Standard", node("CHAIR", {}, [node("LEG", { quantity: 4, unitCost: 25 }), node("SEAT")]), "2026-11-01T00:00:00.000Z");
    const v = getBomView(db, id)!;
    expect(v).toMatchObject({ name: "Chair", variant: "Standard", totalCost: 100, portionCost: null, labourMinutes: null, unpricedComponents: ["SEAT"] });
    expect(v.tree.componentId).toBe("CHAIR");
    expect(v.tree.children.map((c) => [c.componentId, c.cost, c.unpriced])).toEqual([["LEG", 100, false], ["SEAT", 0, true]]);
  });

  it("Recipe: portion cost; Job card: labour minutes", () => {
    const { db, add } = setup();
    const soup = add("Soup", "Recipe", node("SOUP", { portionCount: 4 }, [node("STOCK", { unitCost: 50 }), node("VEG", { unitCost: 70 })]), "2026-11-01T00:00:00.000Z");
    expect(getBomView(db, soup)).toMatchObject({ variant: "Recipe", totalCost: 120, portionCost: 30 });
    const job = add("Service", "JobCard", node("SERVICE", { labourMinutes: 30 }, [node("OIL", { unitCost: 80, labourMinutes: 10 })]), "2026-11-01T00:00:00.000Z");
    const v = getBomView(db, job)!;
    expect(v).toMatchObject({ variant: "JobCard", labourMinutes: 40 });
    expect(v.tree).toMatchObject({ labourMinutes: 30, children: [{ labourMinutes: 10 }] });
  });

  it("null for an unknown or malformed id", () => {
    const { db } = setup();
    expect(getBomView(db, randomUUID())).toBeNull();
    expect(getBomView(db, "nope")).toBeNull();
  });
});
