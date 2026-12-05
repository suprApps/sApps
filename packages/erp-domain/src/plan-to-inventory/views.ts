/**
 * Read-only P2I views for the Hub's own UI (TASK-UI-020): production plans, the inventory log and lots.
 *
 * Each function returns a small, fixed shape (zod-checked), never a raw row:
 *   - no actor DIDs (who made a change is internal), no cost fields;
 *   - lists are capped (default 100, max 500) and ordered newest first.
 * Filters are checked here too, so any caller gets the same rules.
 */
import { and, desc, eq, gte, lte, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { ErpDb } from "../db/client.js";
import { bomDocuments, inventory, inventoryTransactions, lots, productionPlans } from "../db/schema.js";
import { INVENTORY_TX_KINDS, INVENTORY_TX_REASONS, PRODUCTION_PLAN_STATUSES } from "./schemas.js";

const iso = z.iso.datetime();
const limitSchema = z.number().int().min(1).max(500).default(100);

export const PlanSummarySchema = z.strictObject({
  planId: z.uuid(),
  bomId: z.uuid(),
  bomName: z.string().nullable(),
  targetQty: z.number(),
  unit: z.string(),
  scheduledAt: z.string(),
  status: z.enum(PRODUCTION_PLAN_STATUSES),
  updatedAt: z.string(),
});
export type PlanSummary = z.infer<typeof PlanSummarySchema>;

export const PlanDetailSchema = PlanSummarySchema.extend({
  createdAt: z.string(),
  bomVariant: z.string().nullable(),
});
export type PlanDetail = z.infer<typeof PlanDetailSchema>;

export const InventoryLogEntrySchema = z.strictObject({
  id: z.uuid(),
  sku: z.string(),
  description: z.string(),
  kind: z.enum(INVENTORY_TX_KINDS),
  reason: z.enum(INVENTORY_TX_REASONS),
  qty: z.number(),
  unit: z.string(),
  lotId: z.string().nullable(),
  sourceRef: z.string().nullable(),
  createdAt: z.string(),
});
export type InventoryLogEntry = z.infer<typeof InventoryLogEntrySchema>;

export const LotViewSchema = z.strictObject({
  lotId: z.uuid(),
  sku: z.string(),
  description: z.string(),
  quantity: z.number(),
  unit: z.string(),
  producedAt: z.string(),
  expiresAt: z.string().nullable(),
});
export type LotView = z.infer<typeof LotViewSchema>;

export const PlanFilterSchema = z.strictObject({
  status: z.enum(PRODUCTION_PLAN_STATUSES).optional(),
  limit: limitSchema,
});
export const InventoryFilterSchema = z.strictObject({
  sku: z.string().min(1).max(100).optional(),
  lotId: z.uuid().optional(),
  reason: z.enum(INVENTORY_TX_REASONS).optional(),
  from: iso.optional(),
  to: iso.optional(),
  limit: limitSchema,
});
export type PlanFilter = z.input<typeof PlanFilterSchema>;
export type InventoryFilter = z.input<typeof InventoryFilterSchema>;

const planColumns = {
  planId: productionPlans.planId,
  bomId: productionPlans.bomId,
  bomName: bomDocuments.name,
  targetQty: productionPlans.targetQty,
  unit: productionPlans.unit,
  scheduledAt: productionPlans.scheduledAt,
  status: productionPlans.status,
  updatedAt: productionPlans.updatedAt,
};

/** Production plans, newest scheduled first. Throws ZodError on a bad filter. */
export function listProductionPlans(db: ErpDb, filter: PlanFilter = {}): PlanSummary[] {
  const f = PlanFilterSchema.parse(filter);
  const rows = db.select(planColumns).from(productionPlans)
    .leftJoin(bomDocuments, eq(bomDocuments.bomId, productionPlans.bomId))
    .where(f.status ? eq(productionPlans.status, f.status) : undefined)
    .orderBy(desc(productionPlans.scheduledAt), desc(productionPlans.planId))
    .limit(f.limit).all();
  return rows.map((r) => PlanSummarySchema.parse(r));
}

/** One plan with its BOM's name and variant, or null. */
export function getProductionPlanView(db: ErpDb, planId: string): PlanDetail | null {
  if (!z.uuid().safeParse(planId).success) return null;
  const row = db.select({ ...planColumns, createdAt: productionPlans.createdAt, bomVariant: bomDocuments.variant })
    .from(productionPlans)
    .leftJoin(bomDocuments, eq(bomDocuments.bomId, productionPlans.bomId))
    .where(eq(productionPlans.planId, planId)).get();
  return row ? PlanDetailSchema.parse(row) : null;
}

/** The inventory log, newest first. Throws ZodError on a bad filter. */
export function listInventoryLog(db: ErpDb, filter: InventoryFilter = {}): InventoryLogEntry[] {
  const f = InventoryFilterSchema.parse(filter);
  const where: SQL[] = [];
  if (f.sku) where.push(eq(inventory.sku, f.sku));
  if (f.lotId) where.push(eq(inventoryTransactions.lotId, f.lotId));
  if (f.reason) where.push(eq(inventoryTransactions.reason, f.reason));
  if (f.from) where.push(gte(inventoryTransactions.createdAt, f.from));
  if (f.to) where.push(lte(inventoryTransactions.createdAt, f.to));
  const rows = db.select({
    id: inventoryTransactions.id,
    sku: inventory.sku,
    description: inventory.description,
    kind: inventoryTransactions.kind,
    reason: inventoryTransactions.reason,
    qty: inventoryTransactions.qty,
    unit: inventory.unit,
    lotId: inventoryTransactions.lotId,
    sourceRef: inventoryTransactions.sourceRef,
    createdAt: inventoryTransactions.createdAt,
  }).from(inventoryTransactions)
    .innerJoin(inventory, eq(inventory.id, inventoryTransactions.inventoryId))
    .where(where.length > 0 ? and(...where) : undefined)
    .orderBy(desc(inventoryTransactions.createdAt), desc(inventoryTransactions.id))
    .limit(f.limit).all();
  return rows.map((r) => InventoryLogEntrySchema.parse(r));
}

/** One lot with its product, or null. Metadata is not returned (free text the Hub keeps to itself). */
export function getLotView(db: ErpDb, lotId: string): LotView | null {
  if (!z.uuid().safeParse(lotId).success) return null;
  const row = db.select({
    lotId: lots.lotId, sku: inventory.sku, description: inventory.description, quantity: lots.quantity,
    unit: lots.unit, producedAt: lots.producedAt, expiresAt: lots.expiresAt,
  }).from(lots).innerJoin(inventory, eq(inventory.id, lots.inventoryId)).where(eq(lots.lotId, lotId)).get();
  return row ? LotViewSchema.parse(row) : null;
}

/** True when any inventory item tracks lots: the UI then shows the lot column. */
export function lotTrackingInUse(db: ErpDb): boolean {
  return db.select({ id: inventory.id }).from(inventory).where(eq(inventory.lotTracked, true)).limit(1).get() !== undefined;
}
