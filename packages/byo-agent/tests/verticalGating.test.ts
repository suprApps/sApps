// TASK-BYO-061: vertical gating regression suite. Every tool x every vertical, both ways,
// online and island. Runs in CI with the rest of the Vitest suite (merge gate).
import { describe, expect, it, vi } from "vitest";
import { VerticalSchema, type Vertical } from "@sapps/shared-schemas";
import { TOOL_MANIFEST } from "../src/tools/catalogue.js";
import { toolsForVertical } from "../src/tools/manifest.js";
import { createAgentGateway } from "../src/gateway.js";
import type { DomainApi } from "../src/routing/dispatcher.js";

const VERTICALS = VerticalSchema.options as readonly Vertical[];

function gateway() {
  const api = Object.fromEntries(TOOL_MANIFEST.map((t) => [t.name, vi.fn(() => ({}))])) as unknown as DomainApi & Record<string, ReturnType<typeof vi.fn>>;
  return { api, gw: createAgentGateway({ domainApi: api }) };
}

/** Arguments that pass each tool's schema, so a refusal can only come from gating. */
const VALID: Record<string, unknown> = {
  draft_purchase_order: { supplierDID: "did:key:z6MkS", lines: [{ productId: "p", quantity: 1, unitPrice: 1 }] },
  dispatch_purchase_order: { poId: "3f1c1d2e-8a4b-4c3d-9e5f-1a2b3c4d5e6f" },
  get_inventory_levels: {},
  create_sales_order: { lines: [{ productId: "p", quantity: 1, unitPrice: 1 }] },
  roll_up_bom_cost: { bomId: "3f1c1d2e-8a4b-4c3d-9e5f-1a2b3c4d5e6f" },
  create_production_plan: { bomId: "3f1c1d2e-8a4b-4c3d-9e5f-1a2b3c4d5e6f", targetQty: 1, scheduledAt: "2027-01-01T00:00:00.000Z" },
  forecast_harvest: { lotId: "3f1c1d2e-8a4b-4c3d-9e5f-1a2b3c4d5e6f", forecastDateTo: "2027-01-01" },
  create_menu_item: { name: "Soup", price: 1 },
  check_reservation_availability: { date: "2027-01-01", partySize: 2 },
  create_job_card: { description: "Fix", labourMinutes: 1 },
  generate_lease_draft: { propertyId: "U1", leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: 1 },
};

describe("fixtures", () => {
  it("every manifest tool has valid arguments here, and the six verticals are covered", () => {
    expect(Object.keys(VALID).sort()).toEqual(TOOL_MANIFEST.map((t) => t.name).sort());
    for (const tool of TOOL_MANIFEST) expect(tool.parameters.safeParse(VALID[tool.name]).success, tool.name).toBe(true);
    expect(VERTICALS).toHaveLength(6);
  });
});

for (const tool of TOOL_MANIFEST) {
  const allowed = new Set<Vertical>(tool.allowedVerticals);
  const denied = VERTICALS.filter((v) => !allowed.has(v));

  describe(`${tool.name} (allowed: ${tool.allowedVerticals.join(", ")}; ${tool.requiresOnline ? "online only" : "works offline"})`, () => {
    it.each(denied.map((v) => [v]))("absent from the %s tool list, online and island", (v) => {
      expect(toolsForVertical(TOOL_MANIFEST, v, true).map((t) => t.name)).not.toContain(tool.name);
      expect(toolsForVertical(TOOL_MANIFEST, v, false).map((t) => t.name)).not.toContain(tool.name);
    });

    it.each(denied.map((v) => [v]))("a %s Hub calling it gets not_permitted, and the handler never runs", async (v) => {
      const { gw, api } = gateway();
      for (const mode of ["online", "island"] as const) {
        const r = await gw.handleToolCall(gw.init("hub-1", v, mode), { toolName: tool.name, params: VALID[tool.name] });
        expect(r).toEqual({ code: "TOOL_UNAVAILABLE", toolName: tool.name, reason: "not_permitted" });
      }
      expect(api[tool.name]).not.toHaveBeenCalled();
    });

    it.each([...allowed].map((v) => [v]))("present for %s online, and runs", async (v) => {
      expect(toolsForVertical(TOOL_MANIFEST, v, true).map((t) => t.name)).toContain(tool.name);
      const { gw, api } = gateway();
      expect((await gw.handleToolCall(gw.init("hub-1", v, "online"), { toolName: tool.name, params: VALID[tool.name] })).code).toBe("OK");
      expect(api[tool.name]).toHaveBeenCalledOnce();
    });

    if (tool.requiresOnline) {
      it.each([...allowed].map((v) => [v]))("%s in island mode: absent from the list, and a call gets island_mode", async (v) => {
        expect(toolsForVertical(TOOL_MANIFEST, v, false).map((t) => t.name)).not.toContain(tool.name);
        const { gw, api } = gateway();
        const r = await gw.handleToolCall(gw.init("hub-1", v, "island"), { toolName: tool.name, params: VALID[tool.name] });
        expect(r).toEqual({ code: "TOOL_UNAVAILABLE", toolName: tool.name, reason: "island_mode" });
        expect(api[tool.name]).not.toHaveBeenCalled();
      });
    } else {
      it.each([...allowed].map((v) => [v]))("%s in island mode: still listed and runs", async (v) => {
        expect(toolsForVertical(TOOL_MANIFEST, v, false).map((t) => t.name)).toContain(tool.name);
        const { gw } = gateway();
        expect((await gw.handleToolCall(gw.init("hub-1", v, "island"), { toolName: tool.name, params: VALID[tool.name] })).code).toBe("OK");
      });
    }
  });
}

describe("design table spot checks", () => {
  const names = (v: Vertical) => toolsForVertical(TOOL_MANIFEST, v, true).map((t) => t.name);
  it("Reseller has no BOM cost; Manufacturer and Farm do", () => {
    expect(names("Reseller")).not.toContain("roll_up_bom_cost");
    expect(names("Manufacturer")).toContain("roll_up_bom_cost");
    expect(names("Farm")).toContain("roll_up_bom_cost");
  });
  it("only Eatery gets menu tools, only Farm forecasts, only RealEstate drafts leases", () => {
    for (const v of VERTICALS) {
      expect(names(v).includes("create_menu_item")).toBe(v === "Eatery");
      expect(names(v).includes("forecast_harvest")).toBe(v === "Farm");
      expect(names(v).includes("generate_lease_draft")).toBe(v === "RealEstate");
      expect(names(v)).toContain("draft_purchase_order");
    }
  });
  it("no tool has an empty vertical list", () => {
    for (const tool of TOOL_MANIFEST) expect(tool.allowedVerticals.length, tool.name).toBeGreaterThan(0);
  });
});
