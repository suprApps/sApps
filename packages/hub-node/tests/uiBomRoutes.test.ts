// TASK-UI-021 (Hub side): the /api/bom routes.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createErpDb, runMigrations } from "@sapps/erp-domain/db";
import { saveBom } from "@sapps/erp-domain";
import type { Vertical } from "@sapps/shared-schemas";
import { bomRoute } from "../src/uiBomRoutes.js";
import { RouteError } from "../src/uiRouteKit.js";

function setup() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  const bomId = randomUUID();
  saveBom(db, { bomId, hubId: "h", name: "Soup", variant: "Recipe", version: 2, createdAt: "2026-11-01T00:00:00.000Z", root: { nodeId: randomUUID(), componentId: "SOUP", quantity: 1, unit: "pot", portionCount: 4, children: [{ nodeId: randomUUID(), componentId: "VEG", quantity: 1, unit: "kg", unitCost: 40, children: [] }] } });
  return { db, bomId };
}
const call = (db: ReturnType<typeof setup>["db"], path: string, vertical: Vertical = "Eatery", method = "GET") => bomRoute({ erpDb: db, vertical }, method, new URL(path, "http://127.0.0.1"));
const status = (fn: () => unknown) => {
  try {
    fn();
    return 200;
  } catch (e) {
    if (e instanceof RouteError) return e.status;
    throw e;
  }
};

describe("bomRoute", () => {
  it("lists BOMs and gives one costed tree", () => {
    const { db, bomId } = setup();
    expect(call(db, "/api/bom")).toMatchObject({ boms: [{ bomId, name: "Soup", variant: "Recipe", nodeCount: 2 }] });
    expect(call(db, `/api/bom/${bomId}`)).toMatchObject({ bom: { bomId, totalCost: 40, portionCost: 10, tree: { componentId: "SOUP", children: [{ componentId: "VEG", cost: 40 }] } } });
  });

  it("404 for an unknown BOM, 400 for a bad query, 405 for a write", () => {
    const { db } = setup();
    expect(status(() => call(db, `/api/bom/${randomUUID()}`))).toBe(404);
    expect(status(() => call(db, "/api/bom?limit=0"))).toBe(400);
    expect(status(() => call(db, "/api/bom?x=1"))).toBe(400);
    expect(status(() => call(db, "/api/bom", "Eatery", "DELETE"))).toBe(405);
  });

  it("the rule pack decides: Reseller and Real Estate get 403; Workshop and Farm may read", () => {
    const { db } = setup();
    for (const v of ["Reseller", "RealEstate"] as const) expect(status(() => call(db, "/api/bom", v))).toBe(403);
    for (const v of ["Workshop", "Farm", "Manufacturer"] as const) expect(status(() => call(db, "/api/bom", v))).toBe(200);
  });

  it("other paths are not handled here", () => {
    const { db } = setup();
    expect(call(db, "/api/bomb")).toBeNull();
    expect(call(db, "/api/p2i/plans")).toBeNull();
  });
});
