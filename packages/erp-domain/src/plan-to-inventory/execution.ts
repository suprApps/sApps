/**
 * Running a production plan (TASK-UI-020 "Execute plan"), on top of the pure `executePlan` rule.
 *
 *   startProductionPlan    draft -> active
 *   planRequirements       what an active or draft plan would take from stock, and whether it can run now
 *   executeProductionPlan  active -> completed: issue every component, receive the finished goods,
 *                          in one database transaction with the plan's status change
 *
 * How a BOM maps to stock: a node's `componentId` is an inventory SKU of the plan's Hub. The root is
 * the finished item; its `quantity` is how many one batch of the BOM makes. Nodes with children are
 * sub-assemblies: they are not taken from stock, their leaves are. So a leaf's need per unit of output
 * is the product of the quantities on its path below the root, divided by the root quantity.
 * Stock held for confirmed sales orders is not available to a plan.
 * When the finished item is lot-tracked, the run creates a lot for the batch (see `assignLot`).
 */
import { and, asc, eq, inArray, sum } from "drizzle-orm";
import type { ErpDb } from "../db/client.js";
import { inventory, productionPlans, stockReservations } from "../db/schema.js";
import { loadBom, BomNotFound } from "../bom/store.js";
import type { BOMNode } from "../bom/schemas.js";
import { assignLot, executePlan, type PlanComponent } from "./rules.js";
import { ProductionPlanSchema, type ProductionPlan } from "./schemas.js";
import { applyInventoryTransactionsInTx, type Tx } from "./service.js";

type Conn = ErpDb | Tx;

export class PlanNotFound extends Error {
  constructor(public readonly planId: string) {
    super(`PlanNotFound: ${planId}`);
    this.name = "PlanNotFound";
  }
}

export class PlanStateError extends Error {
  constructor(public readonly planId: string, public readonly status: string, expected: string) {
    super(`PlanStateError: plan ${planId} is '${status}', expected '${expected}'`);
    this.name = "PlanStateError";
  }
}

/** The plan cannot run now; `problems` says why, in the same words the requirements view uses. */
export class PlanNotReady extends Error {
  constructor(public readonly planId: string, public readonly problems: RequirementProblem[]) {
    super(`PlanNotReady: plan ${planId}: ${problems.map((p) => `${p.kind} ${p.sku}`).join(", ")}`);
    this.name = "PlanNotReady";
  }
}

// ── Pure: BOM -> components per unit of output ───────────────────────────────

/** Leaf SKUs and how much of each one unit of output takes. Same SKU on several leaves: summed. */
export function bomComponents(root: BOMNode): Array<{ sku: string; qtyPerUnit: number }> {
  const per = new Map<string, number>();
  const walk = (node: BOMNode, factor: number) => {
    for (const child of node.children) {
      const f = factor * child.quantity;
      if (child.children.length === 0) per.set(child.componentId, (per.get(child.componentId) ?? 0) + f);
      else walk(child, f);
    }
  };
  walk(root, 1 / root.quantity);
  return [...per].map(([sku, qtyPerUnit]) => ({ sku, qtyPerUnit })).sort((a, b) => a.sku.localeCompare(b.sku));
}

// ── Requirements ─────────────────────────────────────────────────────────────

export type RequirementProblem =
  | { kind: "no-output-item"; sku: string }
  | { kind: "not-stocked"; sku: string }
  | { kind: "short"; sku: string; required: number; available: number };

export type PlanRequirements = {
  planId: string;
  status: ProductionPlan["status"];
  output: { sku: string; description: string | null; quantity: number; unit: string; lotTracked: boolean };
  components: Array<{ sku: string; description: string | null; required: number; available: number; unit: string | null }>;
  /** True when the plan is active and nothing is missing. */
  ready: boolean;
  problems: RequirementProblem[];
};

function loadPlan(db: Conn, planId: string): ProductionPlan {
  const row = db.select().from(productionPlans).where(eq(productionPlans.planId, planId)).get();
  if (!row) throw new PlanNotFound(planId);
  return ProductionPlanSchema.parse({
    planId: row.planId, hubId: row.hubId, bomId: row.bomId, targetQty: row.targetQty, unit: row.unit,
    scheduledAt: row.scheduledAt, status: row.status,
  });
}

type StockRow = { id: string; sku: string; description: string; unit: string; qtyOnHand: number; lotTracked: boolean };

function stockBySku(db: Conn, hubId: string, skus: string[]): Map<string, StockRow & { available: number }> {
  if (skus.length === 0) return new Map();
  const rows = db.select({
    id: inventory.id, sku: inventory.sku, description: inventory.description, unit: inventory.unit,
    qtyOnHand: inventory.qtyOnHand, lotTracked: inventory.lotTracked,
  }).from(inventory).where(and(eq(inventory.hubId, hubId), inArray(inventory.sku, skus))).orderBy(asc(inventory.id)).all();
  const out = new Map<string, StockRow & { available: number }>();
  for (const r of rows) {
    if (out.has(r.sku)) continue; // one item per SKU: the first by id
    const held = Number(db.select({ q: sum(stockReservations.reserved) }).from(stockReservations)
      .where(eq(stockReservations.inventoryId, r.id)).get()?.q ?? 0);
    out.set(r.sku, { ...r, available: r.qtyOnHand - held });
  }
  return out;
}

function requirementsOf(db: Conn, plan: ProductionPlan) {
  const bom = loadBom(db as ErpDb, plan.bomId);
  const parts = bomComponents(bom.root);
  const stock = stockBySku(db, plan.hubId, [bom.root.componentId, ...parts.map((p) => p.sku)]);
  const output = stock.get(bom.root.componentId);
  const problems: RequirementProblem[] = [];
  if (!output) problems.push({ kind: "no-output-item", sku: bom.root.componentId });
  const components = parts.map((p) => {
    const item = stock.get(p.sku);
    const required = p.qtyPerUnit * plan.targetQty;
    const available = item?.available ?? 0;
    if (!item) problems.push({ kind: "not-stocked", sku: p.sku });
    else if (available < required - 1e-9) problems.push({ kind: "short", sku: p.sku, required, available });
    return { sku: p.sku, description: item?.description ?? null, required, available, unit: item?.unit ?? null, inventoryId: item?.id, qtyPerUnit: p.qtyPerUnit };
  });
  return { bom, output, components, problems };
}

/** What the plan would take and make, and what is missing. Throws PlanNotFound, BomNotFound. */
export function planRequirements(db: ErpDb, planId: string): PlanRequirements {
  const plan = loadPlan(db, planId);
  const r = requirementsOf(db, plan);
  return {
    planId,
    status: plan.status,
    output: {
      sku: r.bom.root.componentId, description: r.output?.description ?? null, quantity: plan.targetQty, unit: plan.unit,
      lotTracked: r.output?.lotTracked ?? false,
    },
    components: r.components.map(({ sku, description, required, available, unit }) => ({ sku, description, required, available, unit })),
    ready: plan.status === "active" && r.problems.length === 0,
    problems: r.problems,
  };
}

// ── Commands ─────────────────────────────────────────────────────────────────

function setStatus(tx: Conn, planId: string, from: string, to: string, now: Date): void {
  const changed = tx.update(productionPlans).set({ status: to, updatedAt: now.toISOString() })
    .where(and(eq(productionPlans.planId, planId), eq(productionPlans.status, from))).run().changes;
  if (changed !== 1) throw new PlanStateError(planId, loadPlan(tx, planId).status, from);
}

/** draft -> active. Throws PlanNotFound, PlanStateError. */
export function startProductionPlan(db: ErpDb, planId: string, now: Date = new Date()): { planId: string; status: "active" } {
  db.transaction((tx) => {
    const plan = loadPlan(tx, planId);
    if (plan.status !== "draft") throw new PlanStateError(planId, plan.status, "draft");
    setStatus(tx, planId, "draft", "active", now);
  });
  return { planId, status: "active" };
}

export type ExecuteDeps = { actorDid: string; newId: () => string; now?: Date };

export type ExecuteResult = {
  planId: string;
  status: "completed";
  /** Inventory transactions written: one issue per component, then the receipt. */
  transactionIds: string[];
  lotId: string | null;
};

/**
 * active -> completed. Takes every component out of stock and puts the finished goods in, with the
 * status change, all or nothing. Throws PlanNotFound, PlanStateError, PlanNotReady.
 */
export function executeProductionPlan(db: ErpDb, planId: string, deps: ExecuteDeps): ExecuteResult {
  const now = deps.now ?? new Date();
  return db.transaction((tx) => {
    const plan = loadPlan(tx, planId);
    if (plan.status !== "active") throw new PlanStateError(planId, plan.status, "active");
    let r;
    try {
      r = requirementsOf(tx, plan);
    } catch (error) {
      if (error instanceof BomNotFound) throw new PlanNotReady(planId, [{ kind: "no-output-item", sku: plan.bomId }]);
      throw error;
    }
    if (r.problems.length > 0 || !r.output) throw new PlanNotReady(planId, r.problems);

    const lot = r.output.lotTracked
      ? assignLot({
        lotId: deps.newId(), hubId: plan.hubId, inventoryId: r.output.id, quantity: plan.targetQty, unit: plan.unit,
        producedAt: now.toISOString(),
      })
      : undefined;
    const components: PlanComponent[] = r.components.map((c) => ({ inventoryId: c.inventoryId!, qtyPerUnit: c.qtyPerUnit }));
    const available = Object.fromEntries(r.components.map((c) => [c.inventoryId!, c.available]));
    const transactions = executePlan(plan, available, {
      outputInventoryId: r.output.id, components, requireLot: r.output.lotTracked, actorDid: deps.actorDid, now, newId: deps.newId,
      ...(lot ? { lot } : {}),
    });
    applyInventoryTransactionsInTx(tx, transactions, { now, ...(lot ? { lots: [lot] } : {}) });
    setStatus(tx, planId, "active", "completed", now);
    return { planId, status: "completed" as const, transactionIds: transactions.map((t) => t.id), lotId: lot?.lotId ?? null };
  });
}
