// TASK-UI-020 (domain side): read-only P2I views.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { inventory, inventoryTransactions, lots, productionPlans } from "../src/db/schema.js";
import { saveBom } from "../src/bom/store.js";
import { getLotView, getProductionPlanView, listInventoryLog, listProductionPlans, lotTrackingInUse } from "../src/plan-to-inventory/views.js";

const ACTOR = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";

function setup() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  const bomId = randomUUID();
  saveBom(db, { bomId, hubId: "h", name: "Chair", variant: "Standard", version: 1, createdAt: "2026-11-01T00:00:00.000Z", root: { nodeId: randomUUID(), componentId: "CHAIR", quantity: 1, unit: "ea", children: [] } });
  const plan = (status: string, scheduledAt: string) => {
    const planId = randomUUID();
    db.insert(productionPlans).values({ planId, hubId: "h", bomId, targetQty: 10, unit: "ea", scheduledAt, status, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z" }).run();
    return planId;
  };
  const item = (sku: string, lotTracked = false) => {
    const id = randomUUID();
    db.insert(inventory).values({ id, hubId: "h", sku, description: `${sku} item`, qtyOnHand: 0, unit: "kg", lotTracked, updatedAt: "2026-11-01T00:00:00.000Z" }).run();
    return id;
  };
  const tx = (inventoryId: string, reason: string, qty: number, createdAt: string, lotId?: string) => {
    const id = randomUUID();
    db.insert(inventoryTransactions).values({ id, inventoryId, kind: qty > 0 ? "receipt" : "issue", reason, qty, lotId: lotId ?? null, sourceRef: "PO-1", actorDid: ACTOR, createdAt }).run();
    return id;
  };
  return { db, bomId, plan, item, tx };
}

describe("listProductionPlans / getProductionPlanView", () => {
  it("lists plans newest scheduled first, with the BOM name, and filters by status", () => {
    const { db, plan } = setup();
    const a = plan("draft", "2026-12-01T08:00:00.000Z");
    const b = plan("active", "2026-12-05T08:00:00.000Z");
    expect(listProductionPlans(db).map((p) => p.planId)).toEqual([b, a]);
    expect(listProductionPlans(db, { status: "active" }).map((p) => p.planId)).toEqual([b]);
    expect(listProductionPlans(db)[0]).toMatchObject({ bomName: "Chair", targetQty: 10, unit: "ea", status: "active" });
    expect(listProductionPlans(db, { limit: 1 })).toHaveLength(1);
    expect(() => listProductionPlans(db, { status: "done" as never })).toThrow();
    expect(() => listProductionPlans(db, { limit: 501 })).toThrow();
  });

  it("gives one plan with the BOM variant, or null", () => {
    const { db, plan } = setup();
    const id = plan("draft", "2026-12-01T08:00:00.000Z");
    expect(getProductionPlanView(db, id)).toMatchObject({ planId: id, bomName: "Chair", bomVariant: "Standard", createdAt: "2026-11-01T00:00:00.000Z" });
    expect(getProductionPlanView(db, randomUUID())).toBeNull();
    expect(getProductionPlanView(db, "not-a-uuid")).toBeNull();
  });
});

describe("listInventoryLog", () => {
  it("joins the product, hides who made the change, newest first", () => {
    const { db, item, tx } = setup();
    const steel = item("STEEL");
    const first = tx(steel, "purchase", 5, "2026-11-01T10:00:00.000Z");
    const second = tx(steel, "production", -2, "2026-11-03T10:00:00.000Z");
    const log = listInventoryLog(db);
    expect(log.map((e) => e.id)).toEqual([second, first]);
    expect(log[0]).toEqual({ id: second, sku: "STEEL", description: "STEEL item", kind: "issue", reason: "production", qty: -2, unit: "kg", lotId: null, sourceRef: "PO-1", createdAt: "2026-11-03T10:00:00.000Z" });
    expect(JSON.stringify(log)).not.toContain(ACTOR);
  });

  it("filters by product, lot, reason and date range", () => {
    const { db, item, tx } = setup();
    const steel = item("STEEL", true);
    const bolt = item("BOLT");
    const lotId = randomUUID();
    db.insert(lots).values({ lotId, hubId: "h", inventoryId: steel, quantity: 5, unit: "kg", producedAt: "2026-11-01T00:00:00.000Z", createdAt: "2026-11-01T00:00:00.000Z" }).run();
    const withLot = tx(steel, "production", 5, "2026-11-02T10:00:00.000Z", lotId);
    tx(steel, "purchase", 5, "2026-11-10T10:00:00.000Z");
    tx(bolt, "sale", -1, "2026-11-05T10:00:00.000Z");
    expect(listInventoryLog(db, { sku: "BOLT" }).map((e) => e.sku)).toEqual(["BOLT"]);
    expect(listInventoryLog(db, { lotId }).map((e) => e.id)).toEqual([withLot]);
    expect(listInventoryLog(db, { reason: "sale" })).toHaveLength(1);
    expect(listInventoryLog(db, { from: "2026-11-04T00:00:00.000Z", to: "2026-11-06T00:00:00.000Z" }).map((e) => e.sku)).toEqual(["BOLT"]);
    expect(() => listInventoryLog(db, { from: "yesterday" })).toThrow();
    expect(() => listInventoryLog(db, { extra: 1 } as never)).toThrow();
  });
});

describe("getLotView / lotTrackingInUse", () => {
  it("gives a lot with its product, without its metadata", () => {
    const { db, item } = setup();
    expect(lotTrackingInUse(db)).toBe(false);
    const steel = item("STEEL", true);
    expect(lotTrackingInUse(db)).toBe(true);
    const lotId = randomUUID();
    db.insert(lots).values({ lotId, hubId: "h", inventoryId: steel, quantity: 5, unit: "kg", producedAt: "2026-11-01T00:00:00.000Z", expiresAt: "2027-01-01T00:00:00.000Z", metadata: JSON.stringify({ supplierBatch: "SECRET-77" }), createdAt: "2026-11-01T00:00:00.000Z" }).run();
    const view = getLotView(db, lotId);
    expect(view).toEqual({ lotId, sku: "STEEL", description: "STEEL item", quantity: 5, unit: "kg", producedAt: "2026-11-01T00:00:00.000Z", expiresAt: "2027-01-01T00:00:00.000Z" });
    expect(JSON.stringify(view)).not.toContain("SECRET-77");
    expect(getLotView(db, randomUUID())).toBeNull();
    expect(getLotView(db, "x")).toBeNull();
  });
});
