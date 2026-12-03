import { describe, it, expect } from "vitest";
import { z } from "zod";
import { toolsForVertical, toolToJsonSchema, type AgentTool } from "../src/tools/manifest.js";

const draftPo: AgentTool = {
  name: "draft_purchase_order",
  description: "Draft a purchase order",
  parameters: z.object({ sku: z.string(), quantity: z.number().positive(), note: z.string().optional() }),
  allowedVerticals: ["Reseller", "Manufacturer", "Farm", "Eatery", "Workshop", "RealEstate"],
  requiresOnline: false,
};
const rollUpBom: AgentTool = {
  name: "roll_up_bom_cost", description: "Roll up BOM cost", parameters: z.object({ bomId: z.string() }),
  allowedVerticals: ["Manufacturer"], requiresOnline: false,
};
const sendPo: AgentTool = {
  name: "send_po", description: "Send a PO", parameters: z.object({ poId: z.string() }),
  allowedVerticals: ["Manufacturer", "Farm"], requiresOnline: true,
};
const manifest = [draftPo, rollUpBom, sendPo];

describe("toolsForVertical", () => {
  it("gives a Reseller only the tools its vertical permits (no BOM tool)", () => {
    expect(toolsForVertical(manifest, "Reseller", true).map((t) => t.name)).toEqual(["draft_purchase_order"]);
  });

  it("gives a Manufacturer the BOM tool", () => {
    expect(toolsForVertical(manifest, "Manufacturer", true).map((t) => t.name)).toEqual(["draft_purchase_order", "roll_up_bom_cost", "send_po"]);
  });

  it("drops online-only tools in island mode", () => {
    expect(toolsForVertical(manifest, "Manufacturer", false).map((t) => t.name)).toEqual(["draft_purchase_order", "roll_up_bom_cost"]);
  });
});

describe("toolToJsonSchema", () => {
  it("builds an OpenAI-style function definition from the zod parameters", () => {
    const def = toolToJsonSchema(draftPo) as { name: string; description: string; parameters: Record<string, unknown> };
    expect(def.name).toBe("draft_purchase_order");
    expect(def.description).toBe("Draft a purchase order");
    expect(def.parameters).toMatchObject({
      type: "object",
      properties: { sku: { type: "string" }, quantity: { type: "number" }, note: { type: "string" } },
      required: ["sku", "quantity"],
    });
    expect("$schema" in def.parameters).toBe(false);
  });
});
