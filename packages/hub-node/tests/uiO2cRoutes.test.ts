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

describe("o2cRoute: disputes from buyers", () => {
  it("lists what buyers disputed, with the buyer's name; bad queries are 400", async () => {
    const { db } = setup();
    const { inboundPurchaseOrders } = await import("@sapps/erp-domain/db");
    const { receiveInvoiceDispute } = await import("@sapps/erp-domain");
    const BUYER = "did:key:z6MkBuyerHub";
    const ME = "did:key:z6MkSupplierHub";
    const poId = randomUUID();
    db.insert(inboundPurchaseOrders).values({ buyerDid: BUYER, poId, supplierDid: ME, currency: "ZAR", totalMinor: 100, issuedAt: "x", receivedAt: "x" }).run();
    const disputeId = randomUUID();
    receiveInvoiceDispute(db, BUYER, {
      kind: "InvoiceDispute", disputeId, poId, invoiceNumber: "INV-7", sku: "SEED", field: "price", poValue: 2_500, grnValue: 2_500, invoiceValue: 2_600,
      disputedAt: "2026-12-07T00:00:00.000Z",
    }, { myDid: ME, now: new Date("2026-12-07T01:00:00.000Z") });

    const body = o2cRoute({ erpDb: db, vertical: "Manufacturer", nameOf: () => null, hubNameOf: (d) => (d === BUYER ? "Green Farm" : null) }, "GET", new URL("/api/o2c/disputes", "http://x"));
    expect(body).toEqual({ disputes: [expect.objectContaining({ disputeId, buyerDid: BUYER, buyerName: "Green Farm", invoiceNumber: "INV-7", invoiceValue: 2_600 })] });
    expect(status(() => call(db, "/api/o2c/disputes?evil=1"))).toBe(400);
    expect(status(() => call(db, "/api/o2c/disputes?limit=0"))).toBe(400);
    expect(status(() => call(db, "/api/o2c/disputes", "Reseller", "POST"))).toBe(405);
  });
});
