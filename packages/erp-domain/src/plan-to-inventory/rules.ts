/**
 * Plan-to-Inventory business rules — TASK-ERP-011.
 *
 * Pure functions: same inputs, same outputs, no I/O. Ids, clock and actor are
 * passed in by the caller; nothing here reads a database, the system clock or
 * a random source.
 */

import {
  InventoryTransactionSchema,
  LotSchema,
  ProductionPlanSchema,
  type InventoryTransaction,
  type Lot,
  type ProductionPlan,
} from "./schemas.js";

// ── Errors ────────────────────────────────────────────────────────────────────

export class PlanNotExecutable extends Error {
  constructor(public readonly planId: string, public readonly status: string) {
    super(`PlanNotExecutable: plan ${planId} is '${status}', expected 'active'`);
    this.name = "PlanNotExecutable";
  }
}

export type Shortage = { inventoryId: string; required: number; available: number };

export class InsufficientInventory extends Error {
  constructor(public readonly shortages: Shortage[]) {
    super(
      `InsufficientInventory: ${shortages
        .map((s) => `${s.inventoryId} needs ${s.required}, has ${s.available}`)
        .join("; ")}`
    );
    this.name = "InsufficientInventory";
  }
}

export class LotRequired extends Error {
  constructor(public readonly planId: string) {
    super(`LotRequired: lot tracking is on but no lot was supplied for plan ${planId}`);
    this.name = "LotRequired";
  }
}

export class LotMismatch extends Error {
  constructor(public readonly planId: string, detail: string) {
    super(`LotMismatch: lot does not match plan ${planId} (${detail})`);
    this.name = "LotMismatch";
  }
}

// ── createProductionPlan ─────────────────────────────────────────────────────

export type CreatePlanParams = {
  planId: string;
  hubId: string;
  bomId: string;
  targetQty: number;
  unit: string;
  scheduledAt: string;
};

/** Build a validated plan in `draft` status. Throws ZodError on bad input. */
export function createProductionPlan(params: CreatePlanParams): ProductionPlan {
  return ProductionPlanSchema.parse({ ...params, status: "draft" });
}

// ── assignLot ────────────────────────────────────────────────────────────────

export type LotBatch = {
  lotId: string;
  hubId: string;
  inventoryId: string;
  quantity: number;
  unit: string;
  producedAt: string;
  /** Explicit expiry. Wins over shelfLifeDays. */
  expiresAt?: string;
  /** Used to derive expiresAt (producedAt + days) when expiresAt is absent. */
  shelfLifeDays?: number;
  metadata?: Record<string, string>;
};

const DAY_MS = 86_400_000;

/** Build a validated lot from a batch. Throws ZodError on bad input. */
export function assignLot(batch: LotBatch): Lot {
  const { shelfLifeDays, ...rest } = batch;
  const lot = { ...rest };
  if (lot.expiresAt === undefined && shelfLifeDays !== undefined) {
    const produced = Date.parse(lot.producedAt);
    lot.expiresAt = new Date(produced + shelfLifeDays * DAY_MS).toISOString();
  }
  return LotSchema.parse(lot);
}

// ── executePlan ──────────────────────────────────────────────────────────────

export type PlanComponent = {
  inventoryId: string;
  /** Quantity consumed per one unit of plan output. */
  qtyPerUnit: number;
};

export type ExecutePlanOptions = {
  /** Inventory item that receives the finished goods. */
  outputInventoryId: string;
  /** Inputs consumed. Defaults to none (e.g. a harvest). */
  components?: PlanComponent[];
  /** Lot for the finished batch (see assignLot). */
  lot?: Lot;
  /** True when the vertical tracks lots; then `lot` is mandatory. */
  requireLot?: boolean;
  actorDid: string;
  now: Date;
  newId: () => string;
};

/**
 * Turn an active plan into inventory transactions: one issue per component
 * (negative qty) and one receipt of the finished goods (positive qty).
 *
 * `currentInventory` maps inventoryId -> quantity on hand. All shortages are
 * reported together; no transaction is returned unless every component is covered.
 * The lot id, when present, is carried by the finished-goods receipt.
 */
export function executePlan(
  plan: ProductionPlan,
  currentInventory: Readonly<Record<string, number>>,
  options: ExecutePlanOptions
): InventoryTransaction[] {
  if (plan.status !== "active") throw new PlanNotExecutable(plan.planId, plan.status);

  const { lot, components = [] } = options;
  if (options.requireLot && !lot) throw new LotRequired(plan.planId);
  if (lot) {
    if (lot.inventoryId !== options.outputInventoryId) {
      throw new LotMismatch(plan.planId, "lot belongs to a different inventory item");
    }
    if (lot.quantity !== plan.targetQty || lot.unit !== plan.unit) {
      throw new LotMismatch(plan.planId, "lot quantity or unit differs from the plan target");
    }
  }

  const needs = components.map((c) => ({
    inventoryId: c.inventoryId,
    required: c.qtyPerUnit * plan.targetQty,
    available: currentInventory[c.inventoryId] ?? 0,
  }));
  const shortages = needs.filter((n) => n.available < n.required);
  if (shortages.length > 0) throw new InsufficientInventory(shortages);

  const createdAt = options.now.toISOString();
  const base = { reason: "production" as const, sourceRef: plan.planId, actorDid: options.actorDid, createdAt };

  const issues = needs.map((n) =>
    InventoryTransactionSchema.parse({
      ...base,
      id: options.newId(),
      inventoryId: n.inventoryId,
      kind: "issue",
      qty: -n.required,
    })
  );

  const receipt = InventoryTransactionSchema.parse({
    ...base,
    id: options.newId(),
    inventoryId: options.outputInventoryId,
    kind: "receipt",
    qty: plan.targetQty,
    ...(lot ? { lotId: lot.lotId } : {}),
  });

  return [...issues, receipt];
}
