// The ready-made agent tool handlers, run through the real gateway on a real erp.db.
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createErpDb, runMigrations, inventory, purchaseOrders, salesOrders, leases, productionPlans } from "@sapps/erp-domain/db";
import { saveBom } from "@sapps/erp-domain";
import { createAgentGateway, TOOL_MANIFEST } from "@sapps/byo-agent";
import type { Vertical } from "@sapps/shared-schemas";
import { createErpAgentDomainApi } from "../src/agentDomainApi.js";

const HUB = "hub-local";
const DID = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const SUPPLIER = "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";

function setup(vertical: Vertical = "Manufacturer") {
  const db = createErpDb(":memory:");
  runMigrations(db);
  const emit = vi.fn();
  const api = createErpAgentDomainApi({ erpDb: db, hubId: HUB, did: DID, vertical, commandBus: { emit }, now: () => new Date("2026-12-01T10:00:00.000Z") });
  const gateway = createAgentGateway({ domainApi: api });
  const session = gateway.init(HUB, vertical, "online");
  const call = (toolName: string, params: unknown) => gateway.handleToolCall(session, { toolName, params });
  return { db, emit, call, gateway };
}

function seedBom(db: ReturnType<typeof setup>["db"]) {
  const bomId = randomUUID();
  saveBom(db, {
    bomId, hubId: HUB, name: "Chair", variant: "Standard", version: 1, createdAt: "2026-11-01T00:00:00.000Z",
    root: {
      nodeId: randomUUID(), componentId: "CHAIR", quantity: 1, unit: "ea", children: [
        { nodeId: randomUUID(), componentId: "LEG", quantity: 4, unit: "ea", unitCost: 25, children: [] },
        { nodeId: randomUUID(), componentId: "SEAT", quantity: 1, unit: "ea", children: [] },
      ],
    },
  });
  return bomId;
}

const po = { supplierDID: SUPPLIER, lines: [{ productId: "STEEL", quantity: 3, unitPrice: 12.5 }] };

describe("ERP agent handlers", () => {
  it("has a handler for every manifest tool", () => {
    const api = createErpAgentDomainApi({ erpDb: setup().db, hubId: HUB, did: DID, vertical: "Farm", commandBus: { emit: vi.fn() } });
    for (const tool of TOOL_MANIFEST) expect(typeof (api as Record<string, unknown>)[tool.name]).toBe("function");
  });

  it("draft_purchase_order stores a draft PO in cents", async () => {
    const { db, call } = setup();
    const r = await call("draft_purchase_order", po);
    expect(r).toMatchObject({ code: "OK", content: { status: "draft", currency: "ZAR", totalMinor: 3750, lines: [{ sku: "STEEL", quantity: 3 }] } });
    expect(db.select().from(purchaseOrders).all()).toHaveLength(1);
  });

  it("dispatch_purchase_order sends the draft as a B2B message and marks it pending", async () => {
    const { db, call, emit } = setup();
    const draft = await call("draft_purchase_order", po);
    const poId = (draft as { content: { poId: string } }).content.poId;
    expect(await call("dispatch_purchase_order", { poId })).toMatchObject({ code: "OK", content: { poId, status: "pending" } });
    expect(emit).toHaveBeenCalledWith("B2BSendRequested", expect.objectContaining({ toHubDID: SUPPLIER }));
    expect(db.select().from(purchaseOrders).get()!.status).toBe("pending");
    // a second dispatch is refused by the domain
    expect(await call("dispatch_purchase_order", { poId })).toMatchObject({ code: "DOMAIN_ERROR" });
  });

  it("dispatch of an unknown PO is a domain error", async () => {
    expect(await setup().call("dispatch_purchase_order", { poId: randomUUID() })).toMatchObject({ code: "DOMAIN_ERROR", errorCode: "PoNotFound" });
  });

  it("get_inventory_levels returns the public projection, filtered by SKU", async () => {
    const { db, call } = setup();
    for (const [sku, q] of [["A", 4], ["B", 9]] as const) {
      db.insert(inventory).values({ id: randomUUID(), hubId: HUB, sku, description: `Item ${sku}`, qtyOnHand: q, unit: "ea", updatedAt: "2026-11-30T00:00:00.000Z" }).run();
    }
    const all = await call("get_inventory_levels", {});
    expect((all as { content: { items: { sku: string }[] } }).content.items.map((i) => i.sku)).toEqual(["A", "B"]);
    const one = await call("get_inventory_levels", { productIds: ["B"] });
    expect(one).toMatchObject({ code: "OK", content: { items: [{ sku: "B", qtyOnHand: 9 }] } });
    expect(Object.keys((one as { content: { items: object[] } }).content.items[0]!).sort()).toEqual(["description", "id", "qtyOnHand", "sku", "unit", "updatedAt"]);
  });

  it("create_sales_order stores a draft order", async () => {
    const { db, call } = setup();
    const r = await call("create_sales_order", { lines: [{ productId: "CHAIR", quantity: 2, unitPrice: 199.99 }] });
    expect(r).toMatchObject({ code: "OK", content: { status: "draft", totalMinor: 39998 } });
    expect(db.select().from(salesOrders).get()!.customerRef).toBe("agent-draft");
  });

  it("roll_up_bom_cost returns costs (owner decision) and lists unpriced parts", async () => {
    const { db, call } = setup();
    const bomId = seedBom(db);
    const r = await call("roll_up_bom_cost", { bomId });
    expect(r).toMatchObject({ code: "OK", content: { bomId, totalCost: 100, unpricedComponents: ["SEAT"] } });
  });

  it("roll_up_bom_cost on a Reseller Hub is not permitted", async () => {
    expect(await setup("Reseller").call("roll_up_bom_cost", { bomId: randomUUID() })).toMatchObject({ reason: "not_permitted" });
  });

  it("create_production_plan stores a draft plan in the BOM's unit", async () => {
    const { db, call } = setup();
    const bomId = seedBom(db);
    const r = await call("create_production_plan", { bomId, targetQty: 10, scheduledAt: "2026-12-10T08:00:00.000Z" });
    expect(r).toMatchObject({ code: "OK", content: { status: "draft", targetQty: 10, unit: "ea" } });
    expect(db.select().from(productionPlans).all()).toHaveLength(1);
    expect(await call("create_production_plan", { bomId: randomUUID(), targetQty: 1, scheduledAt: "2026-12-10T08:00:00.000Z" })).toMatchObject({ errorCode: "BomNotFound" });
  });

  it("generate_lease_draft stores a lease with the rent in cents", async () => {
    const { db, call } = setup("RealEstate");
    const r = await call("generate_lease_draft", { propertyId: "UNIT-4", leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: 8500 });
    expect(r).toMatchObject({ code: "OK", content: { status: "draft", monthlyRentMinor: 850000 } });
    expect(db.select().from(leases).all()).toHaveLength(1);
    expect(await call("generate_lease_draft", { propertyId: "UNIT-4", leaseStartDate: "2027-12-31", leaseEndDate: "2027-01-01", monthlyRentZAR: 8500 }))
      .toMatchObject({ code: "DOMAIN_ERROR", errorCode: "ToolInputRejected", message: expect.stringContaining("leaseEndDate") });
  });

  it("a domain schema rejection is reported without input values", async () => {
    const { call } = setup();
    const r = await call("draft_purchase_order", { supplierDID: "not-a-did-SECRET123", lines: [{ productId: "X", quantity: 1, unitPrice: 1 }] });
    expect(r).toMatchObject({ code: "DOMAIN_ERROR", errorCode: "ToolInputRejected" });
    expect(JSON.stringify(r)).not.toContain("SECRET123");
  });

  it("tools without a domain function say so", async () => {
    for (const [vertical, tool, params] of [
      ["Farm", "forecast_harvest", { lotId: randomUUID(), forecastDateTo: "2027-03-01" }],
      ["Eatery", "create_menu_item", { name: "Soup", price: 45 }],
      ["Workshop", "create_job_card", { description: "Fix", labourMinutes: 30 }],
    ] as const) {
      expect(await setup(vertical).call(tool, params)).toMatchObject({ code: "DOMAIN_ERROR", errorCode: "ToolNotSupported" });
    }
  });

  it("check_reservation_availability gives seats per slot, and no guest details", async () => {
    const { call } = setup("Eatery");
    // No reservation settings on this Hub: closed, no slots.
    const r = await call("check_reservation_availability", { date: "2027-01-01", partySize: 2 });
    expect(JSON.stringify(r)).toContain("\"open\":false");
    expect(JSON.stringify(r)).not.toMatch(/guestName|guestPhone/);
  });

  it("the handler file has no SQL or database driver", () => {
    const src = readFileSync(path.resolve(__dirname, "../src/agentDomainApi.ts"), "utf8");
    for (const banned of ["better-sqlite3", "wa-sqlite", "drizzle", ".insert(", ".select(", "$client"]) expect(src).not.toContain(banned);
  });
});
