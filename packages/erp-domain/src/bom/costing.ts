/**
 * BOM cost roll-up — TASK-ERP-021.
 *
 * Pure: no I/O, no clock. Costs are plain numbers in one currency unit
 * (prices and totals share it); comparisons in tests use tolerance.
 *
 * Rules
 *  - A leaf costs quantity x price. A node with children costs
 *    quantity x (sum of its children's costs); its own component price is ignored.
 *  - Leaf price lookup order: the component's price in `componentPrices`, then each
 *    substitute by ascending priority (first one with a price), then the node's own
 *    `unitCost`. A substitute's `condition` is informational and is not evaluated.
 *  - A leaf with no price anywhere costs 0 and is reported in `unpricedComponents`,
 *    so a missing price is visible rather than silently cheap.
 */

import type { BOMDocument, BOMNode, BOMVariant } from "./schemas.js";

export class InvalidPrice extends Error {
  constructor(public readonly componentId: string, public readonly price: number) {
    super(`InvalidPrice: ${componentId} has price ${price}; prices must be finite and >= 0`);
    this.name = "InvalidPrice";
  }
}

export type NodeCost = {
  nodeId: string;
  componentId: string;
  depth: number; // root = 1
  quantity: number;
  /** Price per unit applied to a leaf; null for assemblies and unpriced leaves. */
  unitPrice: number | null;
  /** Component whose price was used (the primary, or a substitute); null if none. */
  pricedAs: string | null;
  substituted: boolean;
  unpriced: boolean;
  cost: number;
};

export type CostRollupResult = {
  bomId: string;
  variant: BOMVariant;
  totalCost: number;
  /** Pre-order: a node comes before its children. */
  nodes: NodeCost[];
  /** Distinct component ids of unpriced leaves, sorted. */
  unpricedComponents: string[];
  /** Recipe only: totalCost / root.portionCount. */
  portionCost?: number;
  /** JobCard only: sum of node labourMinutes x quantity multiplied down from the root. */
  labourMinutes?: number;
};

type Price = { value: number; pricedAs: string; substituted: boolean };

function priceFor(node: BOMNode, prices: ReadonlyMap<string, number>): Price | null {
  const primary = prices.get(node.componentId);
  if (primary !== undefined) return { value: primary, pricedAs: node.componentId, substituted: false };

  const subs = [...(node.substitutes ?? [])].sort((a, b) => a.priority - b.priority);
  for (const s of subs) {
    const p = prices.get(s.substituteComponentId);
    if (p !== undefined) return { value: p, pricedAs: s.substituteComponentId, substituted: true };
  }

  if (node.unitCost !== undefined) {
    return { value: node.unitCost, pricedAs: node.componentId, substituted: false };
  }
  return null;
}

export function rollUpCost(
  bom: BOMDocument,
  componentPrices: ReadonlyMap<string, number>
): CostRollupResult {
  for (const [componentId, price] of componentPrices) {
    if (!Number.isFinite(price) || price < 0) throw new InvalidPrice(componentId, price);
  }

  const nodes: NodeCost[] = [];
  const unpriced = new Set<string>();
  let labour = 0;

  const visit = (node: BOMNode, depth: number, multiplier: number): number => {
    const effective = multiplier * node.quantity;
    if (node.labourMinutes !== undefined) labour += node.labourMinutes * effective;

    const entry: NodeCost = {
      nodeId: node.nodeId, componentId: node.componentId, depth, quantity: node.quantity,
      unitPrice: null, pricedAs: null, substituted: false, unpriced: false, cost: 0,
    };
    nodes.push(entry); // reserve pre-order position; filled in below

    if (node.children.length > 0) {
      const childTotal = node.children.reduce((sum, c) => sum + visit(c, depth + 1, effective), 0);
      entry.cost = node.quantity * childTotal;
      return entry.cost;
    }

    const price = priceFor(node, componentPrices);
    if (price === null) {
      entry.unpriced = true;
      unpriced.add(node.componentId);
      return 0;
    }
    entry.unitPrice = price.value;
    entry.pricedAs = price.pricedAs;
    entry.substituted = price.substituted;
    entry.cost = node.quantity * price.value;
    return entry.cost;
  };

  const totalCost = visit(bom.root, 1, 1);

  const result: CostRollupResult = {
    bomId: bom.bomId,
    variant: bom.variant,
    totalCost,
    nodes,
    unpricedComponents: [...unpriced].sort(),
  };
  if (bom.variant === "Recipe") result.portionCost = totalCost / bom.root.portionCount!;
  if (bom.variant === "JobCard") result.labourMinutes = labour;
  return result;
}
