// TASK-UI-020 (Hub side): the /api/p2i/ routes.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createErpDb, runMigrations, inventory, inventoryTransactions, productionPlans } from "@sapps/erp-domain/db";
import { saveBom } from "@sapps/erp-domain";
import { p2iRoute, RouteError } from "../src/uiP2iRoutes.js";

function setup() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  const bomId = randomUUID();
  saveBom(db, { bomId, hubId: "h", name: "Chair", variant: "Standard", version: 1, createdAt: "2026-11-01T00:00:00.000Z", root: { nodeId: randomUUID(), componentId: "CHAIR", quantity: 1, unit: "ea", children: [] } });
  const planId = randomUUID();
  db.insert(productionPlans).values({ planId, hubId: "h", bomId, targetQty: 3, unit: "ea", scheduledAt: "2026-12-01T08:00:00.000Z", status: "active", createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }).run();
  const itemId = randomUUID();
  db.insert(inventory).values({ id: itemId, hubId: "h", sku: "STEEL", description: "Steel", qtyOnHand: 5, unit: "kg", lotTracked: true, updatedAt: "2026-11-01T00:00:00.000Z" }).run();
  db.insert(inventoryTransactions).values({ id: randomUUID(), inventoryId: itemId, kind: "receipt", reason: "purchase", qty: 5, actorDid: "did:key:z6MkActor", createdAt: "2026-11-02T00:00:00.000Z" }).run();
  return { db, planId };
}
const call = (db: ReturnType<typeof setup>["db"], path: string, vertical: "Manufacturer" | "Reseller" | "Farm" = "Manufacturer", method = "GET") =>
  p2iRoute({ erpDb: db, vertical }, method, new URL(path, "http://127.0.0.1"));
const status = (fn: () => unknown) => {
  try {
    fn();
    return 200;
  } catch (e) {
    if (e instanceof RouteError) return e.status;
    throw e;
  }
};

describe("p2iRoute", () => {
  it("lists plans, with a status filter", () => {
    const { db, planId } = setup();
    expect(call(db, "/api/p2i/plans")).toMatchObject({ plans: [{ planId, bomName: "Chair", status: "active" }] });
    expect(call(db, "/api/p2i/plans?status=draft")).toEqual({ plans: [] });
  });

  it("gives one plan, 404 for an unknown one", () => {
    const { db, planId } = setup();
    expect(call(db, `/api/p2i/plans/${planId}`)).toMatchObject({ plan: { planId, bomVariant: "Standard" } });
    expect(status(() => call(db, `/api/p2i/plans/${randomUUID()}`))).toBe(404);
  });

  it("gives the inventory log with lot tracking and pending changes, without actor DIDs", () => {
    const { db } = setup();
    const body = call(db, "/api/p2i/inventory?sku=STEEL&limit=10") as { entries: unknown[]; lotTracking: boolean; pendingChanges: number };
    expect(body.entries).toHaveLength(1);
    expect(body.lotTracking).toBe(true);
    expect(body.pendingChanges).toBe(0);
    expect(JSON.stringify(body)).not.toContain("z6MkActor");
  });

  it("refuses bad queries: unknown keys, repeated keys, bad values", () => {
    const { db } = setup();
    for (const q of ["/api/p2i/plans?status=done", "/api/p2i/plans?evil=1", "/api/p2i/plans?limit=abc", "/api/p2i/plans?limit=9999", "/api/p2i/inventory?from=yesterday", "/api/p2i/inventory?sku=a&sku=b"]) {
      expect(status(() => call(db, q))).toBe(400);
    }
  });

  it("a vertical without P2I gets 403, and only GET is allowed", () => {
    const { db } = setup();
    expect(status(() => call(db, "/api/p2i/plans", "Reseller"))).toBe(403);
    expect(status(() => call(db, "/api/p2i/plans", "Farm"))).toBe(200);
    expect(status(() => call(db, "/api/p2i/plans", "Manufacturer", "POST"))).toBe(405);
  });

  it("lot route: 404 for an unknown lot; other paths are not handled here", () => {
    const { db } = setup();
    expect(status(() => call(db, `/api/p2i/lots/${randomUUID()}`))).toBe(404);
    expect(status(() => call(db, "/api/p2i/other"))).toBe(404);
    expect(call(db, "/api/hub")).toBeNull();
  });
});
