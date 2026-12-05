// TASK-UI-023 (Hub side): the /api/o2c/ routes.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createErpDb, runMigrations } from "@sapps/erp-domain/db";
import type { Vertical } from "@sapps/shared-schemas";
import { o2cRoute } from "../src/uiO2cRoutes.js";
import { RouteError } from "../src/uiRouteKit.js";
import { seedSales } from "./o2cFixture.js";

const CLERK = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";

function setup() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  return { db, ...seedSales(db, CLERK) };
}
const call = (db: ReturnType<typeof setup>["db"], path: string, vertical: Vertical = "Manufacturer", method = "GET") =>
  o2cRoute({ erpDb: db, vertical, nameOf: (d) => (d === CLERK ? "Thandi" : null) }, method, new URL(path, "http://127.0.0.1"));
const status = (fn: () => unknown) => {
  try {
    fn();
    return 200;
  } catch (e) {
    if (e instanceof RouteError) return e.status;
    throw e;
  }
};

describe("o2cRoute", () => {
  it("lists orders and leases, reads one order and one invoice with the amender's name", () => {
    const { db, orderId, invoiceId, leaseId } = setup();
    expect(call(db, "/api/o2c/orders")).toMatchObject({ orders: [{ orderId: leaseId, variant: "Lease" }, { orderId, variant: "Standard" }] });
    expect(call(db, "/api/o2c/orders?variant=Lease")).toMatchObject({ orders: [{ orderId: leaseId }] });
    expect(call(db, `/api/o2c/orders/${orderId}`)).toMatchObject({ order: { orderId, lines: [{ dispatched: 4 }], invoices: [{ invoiceId, amendmentCount: 1 }] } });
    const body = call(db, `/api/o2c/invoices/${invoiceId}`);
    expect(body).toMatchObject({ invoice: { invoiceId, amendments: [{ field: "price", oldValue: 12_000, newValue: 11_000, amendedBy: "Thandi" }] } });
    expect(JSON.stringify(body)).not.toContain(CLERK);
  });

  it("errors: 404 unknown ids and paths, 400 bad queries, 405 writes", () => {
    const { db } = setup();
    expect(status(() => call(db, `/api/o2c/orders/${randomUUID()}`))).toBe(404);
    expect(status(() => call(db, `/api/o2c/invoices/${randomUUID()}`))).toBe(404);
    expect(status(() => call(db, "/api/o2c/other"))).toBe(404);
    for (const q of ["?status=lost", "?variant=Rental", "?limit=0", "?evil=1"]) expect(status(() => call(db, `/api/o2c/orders${q}`))).toBe(400);
    expect(status(() => call(db, "/api/o2c/orders", "Manufacturer", "POST"))).toBe(405);
  });

  it("every vertical has O2C (Real Estate as leases); other paths are not handled here", () => {
    const { db } = setup();
    for (const v of ["Reseller", "Manufacturer", "Farm", "Eatery", "Workshop", "RealEstate"] as const) expect(status(() => call(db, "/api/o2c/orders", v))).toBe(200);
    expect(call(db, "/api/o2cx")).toBeNull();
    expect(call(db, "/api/p2p/orders")).toBeNull();
  });
});
