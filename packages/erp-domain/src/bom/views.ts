/**
 * Read-only BOM views for the Hub's own UI (TASK-UI-021): the BOM list and one BOM as a costed tree.
 *
 * The tree is the stored BOM with each node's rolled-up cost from rollUpCost (node unit costs only; no
 * outside price list). Costs are the Hub's own data: these views are for the Hub's UI, never for a
 * consumer or an agent projection. Lists are capped (default 100, max 500).
 */
import { asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { ErpDb } from "../db/client.js";
import { bomDocuments, bomNodes } from "../db/schema.js";
import { BOM_VARIANTS, type BOMNode } from "./schemas.js";
import { BomNotFound, loadBom } from "./store.js";
import { rollUpCost } from "./costing.js";

export const BomSummarySchema = z.strictObject({
  bomId: z.uuid(),
  name: z.string(),
  variant: z.enum(BOM_VARIANTS),
  version: z.number().int(),
  createdAt: z.string(),
  nodeCount: z.number().int(),
});
export type BomSummary = z.infer<typeof BomSummarySchema>;

export type BomTreeNode = {
  nodeId: string;
  componentId: string;
  quantity: number;
  unit: string;
  /** Rolled-up cost of this node (its children for an assembly). */
  cost: number;
  unpriced: boolean;
  substituted: boolean;
  portionCount?: number;
  labourMinutes?: number;
  children: BomTreeNode[];
};

export type BomView = {
  bomId: string;
  name: string;
  variant: (typeof BOM_VARIANTS)[number];
  version: number;
  createdAt: string;
  totalCost: number;
  /** Recipe: total cost / the root's portion count. */
  portionCost: number | null;
  /** Job card: labour minutes for the whole job. */
  labourMinutes: number | null;
  unpricedComponents: string[];
  tree: BomTreeNode;
};

export const BomListFilterSchema = z.strictObject({ limit: z.number().int().min(1).max(500).default(100) });

/** BOMs, newest first, with how many nodes each has. */
export function listBoms(db: ErpDb, filter: z.input<typeof BomListFilterSchema> = {}): BomSummary[] {
  const f = BomListFilterSchema.parse(filter);
  const rows = db.select({
    bomId: bomDocuments.bomId, name: bomDocuments.name, variant: bomDocuments.variant, version: bomDocuments.version,
    createdAt: bomDocuments.createdAt, nodeCount: sql<number>`count(${bomNodes.nodeId})`,
  }).from(bomDocuments)
    .leftJoin(bomNodes, eq(bomNodes.bomId, bomDocuments.bomId))
    .groupBy(bomDocuments.bomId)
    .orderBy(desc(bomDocuments.createdAt), asc(bomDocuments.name)).limit(f.limit).all();
  return rows.map((r) => BomSummarySchema.parse(r));
}

/** One BOM as a costed tree, or null when it is not in this Hub. */
export function getBomView(db: ErpDb, bomId: string): BomView | null {
  if (!z.uuid().safeParse(bomId).success) return null;
  let bom;
  try {
    bom = loadBom(db, bomId);
  } catch (error) {
    if (error instanceof BomNotFound) return null;
    throw error;
  }
  const result = rollUpCost(bom, new Map());
  const costs = new Map(result.nodes.map((n) => [n.nodeId, n]));
  const toTree = (node: BOMNode): BomTreeNode => {
    const c = costs.get(node.nodeId)!;
    return {
      nodeId: node.nodeId, componentId: node.componentId, quantity: node.quantity, unit: node.unit,
      cost: c.cost, unpriced: c.unpriced, substituted: c.substituted,
      ...(node.portionCount !== undefined ? { portionCount: node.portionCount } : {}),
      ...(node.labourMinutes !== undefined ? { labourMinutes: node.labourMinutes } : {}),
      children: node.children.map(toTree),
    };
  };
  return {
    bomId: bom.bomId, name: bom.name, variant: bom.variant, version: bom.version, createdAt: bom.createdAt,
    totalCost: result.totalCost,
    portionCost: result.portionCost ?? null,
    labourMinutes: result.labourMinutes ?? null,
    unpricedComponents: result.unpricedComponents,
    tree: toTree(bom.root),
  };
}
