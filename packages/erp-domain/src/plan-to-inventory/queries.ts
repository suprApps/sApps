/**
 * Small P2I reads and writes used by the BYO-Agent tool handlers (and anything else that needs them).
 *
 * - `listInventoryLevels`: on-hand quantities as the public inventory projection
 *   (id, sku, description, qtyOnHand, unit, updatedAt). No cost or supplier field can come out.
 * - `saveProductionPlan`: store a validated draft plan. The BOM must exist.
 */
import { asc, eq, inArray } from "drizzle-orm";
import type { ErpDb } from "../db/client.js";
import { bomDocuments, inventory, productionPlans } from "../db/schema.js";
import { projectInventoryItem } from "../shared/projection.js";
import { ProductionPlanSchema, type ProductionPlan } from "./schemas.js";
import { BomNotFound } from "../bom/store.js";

export type InventoryLevel = { id: string; sku: string; description: string; qtyOnHand: number; unit: string; updatedAt: string };

/** On-hand levels for the given SKUs, or for every item when `skus` is absent or empty. Sorted by SKU. */
export function listInventoryLevels(db: ErpDb, skus?: readonly string[]): InventoryLevel[] {
  const query = db.select().from(inventory);
  const rows = (skus && skus.length > 0 ? query.where(inArray(inventory.sku, [...skus])) : query).orderBy(asc(inventory.sku), asc(inventory.id)).all();
  return rows.map((r) => projectInventoryItem(r) as InventoryLevel);
}

/** Store a draft production plan. Throws BomNotFound when the BOM is not in this Hub, ZodError on bad input. */
export function saveProductionPlan(db: ErpDb, input: unknown, now: Date = new Date()): ProductionPlan {
  const plan = ProductionPlanSchema.parse(input);
  if (!db.select({ bomId: bomDocuments.bomId }).from(bomDocuments).where(eq(bomDocuments.bomId, plan.bomId)).get()) {
    throw new BomNotFound(plan.bomId);
  }
  const ts = now.toISOString();
  db.insert(productionPlans).values({ ...plan, createdAt: ts, updatedAt: ts }).run();
  return plan;
}
