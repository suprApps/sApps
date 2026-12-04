/**
 * The canonical tool manifest (design.md, "Full Tool Manifest").
 *
 * Every tool an agent may ever call is listed here, with its parameter schema, the verticals that
 * may use it and whether it needs the network. `toolsForVertical` filters this list per Hub; the
 * dispatcher validates against these schemas before any domain call.
 *
 * Each entry keeps its literal name and schema type, so `DomainApi` (routing/dispatcher.ts) can
 * require one correctly typed handler per tool.
 */
import { z } from "zod";
import type { Vertical } from "@sapps/shared-schemas";
import type { AgentTool } from "./manifest.js";

/** Keeps the literal `name` and the exact schema type while checking the entry is an AgentTool. */
function defineTool<const N extends string, S extends z.ZodObject<z.ZodRawShape>>(
  tool: Omit<AgentTool, "name" | "parameters"> & { name: N; parameters: S }
): Omit<AgentTool, "name" | "parameters"> & { name: N; parameters: S } {
  return tool;
}

const ALL: Vertical[] = ["Reseller", "Manufacturer", "Farm", "Eatery", "Workshop", "RealEstate"];

const orderLine = z.object({
  productId: z.string(),
  quantity: z.number().positive(),
  unitPrice: z.number().nonnegative(),
});

export const TOOL_MANIFEST = [
  // ── Cross-vertical ────────────────────────────────────────────────
  defineTool({
    name: "draft_purchase_order",
    description: "Create a draft purchase order for a supplier Hub.",
    parameters: z.object({ supplierDID: z.string(), lines: z.array(orderLine).min(1) }),
    allowedVerticals: ALL,
    requiresOnline: false, // drafts locally; sending is dispatch_purchase_order
  }),
  defineTool({
    name: "dispatch_purchase_order",
    description: "Send a draft purchase order to its supplier Hub.",
    parameters: z.object({ poId: z.uuid() }),
    allowedVerticals: ALL,
    requiresOnline: true,
  }),
  defineTool({
    name: "get_inventory_levels",
    description: "Return current inventory quantities for one or more products.",
    parameters: z.object({ productIds: z.array(z.string()).optional() }), // absent = all products
    allowedVerticals: ALL,
    requiresOnline: false,
  }),
  defineTool({
    name: "create_sales_order",
    description: "Create a sales order for a customer.",
    parameters: z.object({ customerDID: z.string().optional(), lines: z.array(orderLine).min(1) }),
    allowedVerticals: ALL,
    requiresOnline: false,
  }),

  // ── Manufacturer / Farm ───────────────────────────────────────────
  defineTool({
    name: "roll_up_bom_cost",
    description: "Calculate the total and per-component cost of a Bill of Materials.",
    parameters: z.object({ bomId: z.uuid() }),
    allowedVerticals: ["Manufacturer", "Farm"],
    requiresOnline: false,
    // Owner decision (PR #9): the cost roll-up is the point of this tool, so its result keeps cost
    // fields. Every other tool still has all cost figures removed.
    resultAllows: ["cost"],
  }),
  defineTool({
    name: "create_production_plan",
    description: "Create a production plan from a BOM.",
    parameters: z.object({ bomId: z.uuid(), targetQty: z.number().positive(), scheduledAt: z.iso.datetime() }),
    allowedVerticals: ["Manufacturer", "Farm"],
    requiresOnline: false,
  }),

  // ── Farm only ─────────────────────────────────────────────────────
  defineTool({
    name: "forecast_harvest",
    description: "Generate a harvest forecast for a crop lot.",
    parameters: z.object({ lotId: z.uuid(), forecastDateTo: z.iso.date() }),
    allowedVerticals: ["Farm"],
    requiresOnline: false,
  }),

  // ── Eatery only ───────────────────────────────────────────────────
  defineTool({
    name: "create_menu_item",
    description: "Add a new item to the Eatery's public menu.",
    parameters: z.object({
      name: z.string(),
      description: z.string().optional(),
      price: z.number().positive(),
      recipeId: z.uuid().optional(),
    }),
    allowedVerticals: ["Eatery"],
    requiresOnline: false,
  }),
  defineTool({
    name: "check_reservation_availability",
    description: "Check available seating for a date and party size.",
    parameters: z.object({ date: z.iso.date(), partySize: z.number().int().positive() }),
    allowedVerticals: ["Eatery"],
    requiresOnline: false,
  }),

  // ── Workshop only ─────────────────────────────────────────────────
  defineTool({
    name: "create_job_card",
    description: "Create a job card for a repair or service task.",
    parameters: z.object({
      description: z.string(),
      labourMinutes: z.number().nonnegative(),
      parts: z.array(z.object({ componentId: z.string(), quantity: z.number().positive() })).optional(),
    }),
    allowedVerticals: ["Workshop"],
    requiresOnline: false,
  }),

  // ── Real Estate only ──────────────────────────────────────────────
  defineTool({
    name: "generate_lease_draft",
    description: "Create a draft lease agreement for a property.",
    parameters: z.object({
      propertyId: z.string(),
      tenantDID: z.string().optional(),
      leaseStartDate: z.iso.date(),
      leaseEndDate: z.iso.date(),
      monthlyRentZAR: z.number().positive(),
    }),
    allowedVerticals: ["RealEstate"],
    requiresOnline: false,
  }),
] as const;

export type ManifestTool = (typeof TOOL_MANIFEST)[number];
export type ToolName = ManifestTool["name"];
/** The validated (parsed) arguments a tool's handler receives. */
export type ToolParams<N extends ToolName> = z.output<Extract<ManifestTool, { name: N }>["parameters"]>;
