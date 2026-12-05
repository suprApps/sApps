// TASK-UI-022 (Hub side): the /api/p2p/ routes.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createErpDb, runMigrations } from "@sapps/erp-domain/db";
import type { Vertical } from "@sapps/shared-schemas";
import { p2pRoute } from "../src/uiP2pRoutes.js";
import { RouteError } from "../src/uiRouteKit.js";
import { seedPoWithException, SUPPLIER } from "./p2pFixture.js";

function setup() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  return { db, ...seedPoWithException(db) };
}
let writable = true;
const call = (db: ReturnType<typeof setup>["db"], path: string, method = "GET", vertical: Vertical = "Farm") =>
  p2pRoute({ erpDb: db, vertical, writable: () => writable, now: () => new Date("2026-12-07T00:00:00.000Z") }, method, new URL(path, "http://127.0.0.1"));
const status = (fn: () => unknown) => {
  try {
    fn();
    return 200;
  } catch (e) {
    if (e instanceof RouteError) return e.status;
    throw e;
  }
};

describe("p2pRoute", () => {
  it("lists orders and gives one order with its exception", () => {
    const { db, poId, exceptionId } = setup();
    expect(call(db, "/api/p2p/orders")).toMatchObject({ orders: [{ poId, sync: "conflict", openExceptions: 1, status: "received" }] });
    expect(call(db, "/api/p2p/orders?status=draft")).toEqual({ orders: [] });
    expect(call(db, `/api/p2p/orders?supplier=${encodeURIComponent(SUPPLIER)}`)).toMatchObject({ orders: [{ poId }] });
    expect(call(db, `/api/p2p/orders/${poId}`)).toMatchObject({ order: { poId, exceptions: [{ exceptionId, field: "price", poValue: 2_500, invoiceValue: 2_600 }] } });
  });

  it("resolves an exception once; the PO becomes invoiced", () => {
    writable = true;
    const { db, poId, exceptionId } = setup();
    expect(call(db, `/api/p2p/exceptions/${exceptionId}/resolve`, "POST")).toEqual({ exceptionId, poId, poStatus: "invoiced" });
    expect(status(() => call(db, `/api/p2p/exceptions/${exceptionId}/resolve`, "POST"))).toBe(409);
    expect(call(db, `/api/p2p/orders/${poId}`)).toMatchObject({ order: { sync: "synced", exceptions: [{ status: "resolved", resolvedAt: "2026-12-07T00:00:00.000Z" }] } });
  });

  it("disputes an exception once; the PO stays received and reads pending", () => {
    writable = true;
    const { db, poId, exceptionId } = setup();
    expect(call(db, `/api/p2p/exceptions/${exceptionId}/dispute`, "POST")).toEqual({ exceptionId, poId, poStatus: "received" });
    expect(status(() => call(db, `/api/p2p/exceptions/${exceptionId}/dispute`, "POST"))).toBe(409);
    expect(status(() => call(db, `/api/p2p/exceptions/${exceptionId}/resolve`, "POST"))).toBe(409);
    expect(call(db, `/api/p2p/orders/${poId}`)).toMatchObject({ order: { sync: "pending", disputedExceptions: 1, exceptions: [{ status: "disputed" }] } });
    expect(status(() => call(db, `/api/p2p/exceptions/${exceptionId}/dispute`))).toBe(405);
    expect(status(() => call(db, `/api/p2p/exceptions/${exceptionId}/ignore`, "POST"))).toBe(404);
  });

  it("a read-only Hub cannot resolve, and nothing changes", () => {
    const { db, poId, exceptionId } = setup();
    writable = false;
    try {
      expect(status(() => call(db, `/api/p2p/exceptions/${exceptionId}/resolve`, "POST"))).toBe(409);
      expect(status(() => call(db, `/api/p2p/exceptions/${exceptionId}/dispute`, "POST"))).toBe(409);
    } finally {
      writable = true;
    }
    expect(call(db, `/api/p2p/orders/${poId}`)).toMatchObject({ order: { openExceptions: 1 } });
  });

  it("errors: unknown ids 404, bad queries 400, wrong methods 405", () => {
    const { db, exceptionId } = setup();
    expect(status(() => call(db, `/api/p2p/orders/${randomUUID()}`))).toBe(404);
    expect(status(() => call(db, "/api/p2p/orders/not-an-id"))).toBe(404);
    expect(status(() => call(db, `/api/p2p/exceptions/${randomUUID()}/resolve`, "POST"))).toBe(404);
    expect(status(() => call(db, "/api/p2p/exceptions/abc/resolve", "POST"))).toBe(404);
    for (const q of ["?status=lost", "?supplier=bob", "?limit=0", "?evil=1", "?status=draft&status=paid"]) expect(status(() => call(db, `/api/p2p/orders${q}`))).toBe(400);
    expect(status(() => call(db, `/api/p2p/exceptions/${exceptionId}/resolve?x=1`, "POST"))).toBe(400);
    expect(status(() => call(db, `/api/p2p/exceptions/${exceptionId}/resolve`))).toBe(405);
    expect(status(() => call(db, "/api/p2p/orders", "POST"))).toBe(405);
    expect(status(() => call(db, "/api/p2p/other"))).toBe(404);
  });

  it("every vertical has P2P; other paths are not handled here", () => {
    const { db } = setup();
    for (const v of ["Reseller", "Manufacturer", "Farm", "Eatery", "Workshop", "RealEstate"] as const) expect(status(() => call(db, "/api/p2p/orders", "GET", v))).toBe(200);
    expect(call(db, "/api/p2pp")).toBeNull();
    expect(call(db, "/api/bom")).toBeNull();
  });
});
