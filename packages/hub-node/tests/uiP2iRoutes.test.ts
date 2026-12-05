// TASK-UI-020 (Hub side): the /api/p2i/ routes.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createErpDb, runMigrations, inventory, inventoryTransactions, productionPlans } from "@sapps/erp-domain/db";
import { saveBom } from "@sapps/erp-domain";
import { p2iRoute, PlanNotReadyError, RouteError } from "../src/uiP2iRoutes.js";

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

describe("p2iRoute: running a plan", () => {
  const OWNER = "did:key:z6MkOwner";
  /** A draft plan for 2 TABLE, each taking 4 LEG; LEG stock is `legs`. */
  function plan(legs: number) {
    const db = createErpDb(":memory:");
    runMigrations(db);
    const bomId = randomUUID();
    saveBom(db, {
      bomId, hubId: "h", name: "Table", variant: "Standard", version: 1, createdAt: "2026-11-01T00:00:00.000Z",
      root: { nodeId: randomUUID(), componentId: "TABLE", quantity: 1, unit: "ea", children: [{ nodeId: randomUUID(), componentId: "LEG", quantity: 4, unit: "ea", children: [] }] },
    });
    for (const [sku, qty] of [["TABLE", 0], ["LEG", legs]] as const) {
      db.insert(inventory).values({ id: `inv-${sku}`, hubId: "h", sku, description: sku, qtyOnHand: qty, unit: "ea", updatedAt: "x" }).run();
    }
    const planId = randomUUID();
    db.insert(productionPlans).values({ planId, hubId: "h", bomId, targetQty: 2, unit: "ea", scheduledAt: "2026-12-01T08:00:00.000Z", status: "draft", createdAt: "x", updatedAt: "x" }).run();
    return { db, planId };
  }
  const run = (db: ReturnType<typeof plan>["db"], path: string, opts: { method?: string; writable?: boolean; actor?: string | null } = {}) =>
    p2iRoute(
      { erpDb: db, vertical: "Manufacturer", writable: () => opts.writable ?? true, ...(opts.actor === null ? {} : { actorDid: opts.actor ?? OWNER }) },
      opts.method ?? "POST", new URL(path, "http://127.0.0.1"),
    );
  const legs = (db: ReturnType<typeof plan>["db"]) => db.select().from(inventory).all().find((i) => i.sku === "LEG")!.qtyOnHand;

  it("requirements, start, execute: stock moves and the plan completes, recorded as the owner", () => {
    const { db, planId } = plan(10);
    expect(run(db, `/api/p2i/plans/${planId}/requirements`, { method: "GET" })).toMatchObject({
      requirements: { status: "draft", ready: false, output: { sku: "TABLE", quantity: 2 }, components: [{ sku: "LEG", required: 8, available: 10 }], problems: [] },
    });
    expect(run(db, `/api/p2i/plans/${planId}/start`)).toEqual({ planId, status: "active" });
    expect(run(db, `/api/p2i/plans/${planId}/execute`)).toEqual({ planId, status: "completed", lotId: null });
    expect(legs(db)).toBe(2);
    expect(db.select().from(inventoryTransactions).all().every((t) => t.actorDid === OWNER)).toBe(true);
    expect(status(() => run(db, `/api/p2i/plans/${planId}/execute`))).toBe(409); // PLAN_STATE
  });

  it("a plan short of stock is 409 PLAN_NOT_READY with the problems; nothing moves", () => {
    const { db, planId } = plan(3);
    run(db, `/api/p2i/plans/${planId}/start`);
    let error: unknown;
    try { run(db, `/api/p2i/plans/${planId}/execute`); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(PlanNotReadyError);
    expect(error).toMatchObject({ status: 409, code: "PLAN_NOT_READY", problems: [{ kind: "short", sku: "LEG", required: 8, available: 3 }] });
    expect(legs(db)).toBe(3);
  });

  it("refuses writes on a read-only Hub or without a user, a GET, a query string, an unknown plan", () => {
    const { db, planId } = plan(10);
    const code = (fn: () => unknown) => { try { fn(); return null; } catch (e) { return (e as RouteError).code; } };
    expect(code(() => run(db, `/api/p2i/plans/${planId}/start`, { writable: false }))).toBe("HUB_READ_ONLY");
    expect(code(() => run(db, `/api/p2i/plans/${planId}/start`, { actor: null }))).toBe("HUB_READ_ONLY");
    expect(code(() => run(db, `/api/p2i/plans/${planId}/start`, { method: "GET" }))).toBe("METHOD_NOT_ALLOWED");
    expect(code(() => run(db, `/api/p2i/plans/${planId}/start?x=1`))).toBe("BAD_QUERY");
    expect(code(() => run(db, `/api/p2i/plans/${randomUUID()}/start`))).toBe("NOT_FOUND");
    expect(code(() => run(db, `/api/p2i/plans/${randomUUID()}/requirements`, { method: "GET" }))).toBe("NOT_FOUND");
    expect(legs(db)).toBe(10);
  });

  it("a vertical without P2I cannot run plans either", () => {
    const { db, planId } = plan(10);
    expect(status(() => p2iRoute({ erpDb: db, vertical: "Reseller", writable: () => true, actorDid: OWNER }, "POST", new URL(`/api/p2i/plans/${planId}/start`, "http://x")))).toBe(403);
  });
});
