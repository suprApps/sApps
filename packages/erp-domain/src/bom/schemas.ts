/**
 * Bill of Materials zod schemas — TASK-ERP-020.
 *
 * Depth counts levels with the root as level 1; a tree may have at most 10.
 * Depth is measured iteratively on the raw input BEFORE zod recurses, so a
 * hostile, very deep payload is rejected without exhausting the call stack.
 */

import { z } from "zod";

export const MAX_BOM_DEPTH = 10;
export const BOM_VARIANTS = ["Standard", "Recipe", "JobCard"] as const;
export type BOMVariant = (typeof BOM_VARIANTS)[number];

// ── Substitution rule ────────────────────────────────────────────────────────

export const SubstitutionRuleSchema = z.object({
  substituteComponentId: z.string().min(1),
  priority: z.number().int().nonnegative(), // 0 = highest
  condition: z.string().min(1).optional(), // e.g. "out_of_stock"
});
export type SubstitutionRule = z.infer<typeof SubstitutionRuleSchema>;

// ── Node ─────────────────────────────────────────────────────────────────────

export type BOMNode = {
  nodeId: string;
  componentId: string;
  quantity: number;
  unit: string;
  unitCost?: number;
  children: BOMNode[];
  substitutes?: SubstitutionRule[];
  portionCount?: number; // Recipe
  labourMinutes?: number; // JobCard
};

const finite = z.number().finite();

const NodeShape: z.ZodType<BOMNode> = z.lazy(() =>
  z
    .object({
      nodeId: z.string().uuid(),
      componentId: z.string().min(1),
      quantity: finite.positive(),
      unit: z.string().min(1),
      unitCost: finite.nonnegative().optional(),
      children: z.array(NodeShape),
      substitutes: z.array(SubstitutionRuleSchema).optional(),
      portionCount: finite.positive().optional(),
      labourMinutes: finite.nonnegative().optional(),
    })
    .superRefine((n, ctx) => {
      const subs = n.substitutes ?? [];
      if (new Set(subs.map((s) => s.priority)).size !== subs.length) {
        ctx.addIssue({ code: "custom", path: ["substitutes"], message: "substitute priorities must be unique" });
      }
      if (subs.some((s) => s.substituteComponentId === n.componentId)) {
        ctx.addIssue({ code: "custom", path: ["substitutes"], message: "a component cannot substitute itself" });
      }
    })
);

/**
 * Levels in a raw tree (root = 1). Iterative; returns Infinity for cycles or
 * shapes that are not nodes with an array `children`.
 */
export function bomDepth(root: unknown): number {
  let deepest = 0;
  const seen = new Set<object>();
  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 1 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (typeof node !== "object" || node === null) return deepest; // zod reports the shape error
    if (seen.has(node)) return Infinity;
    seen.add(node);
    deepest = Math.max(deepest, depth);
    if (deepest > MAX_BOM_DEPTH) return deepest;
    const children = (node as { children?: unknown }).children;
    if (Array.isArray(children)) {
      for (const child of children) stack.push({ node: child, depth: depth + 1 });
    }
  }
  return deepest;
}

function depthGuard(pick: (v: unknown) => unknown) {
  return z.unknown().superRefine((v, ctx) => {
    const depth = bomDepth(pick(v));
    if (depth > MAX_BOM_DEPTH) {
      ctx.addIssue({
        code: "custom",
        message: `BOM tree is deeper than ${MAX_BOM_DEPTH} levels`,
      });
    }
  });
}

/** A node (and its subtree). Rejects trees deeper than 10 levels. */
export const BOMNodeSchema = depthGuard((v) => v).pipe(NodeShape);

// ── Document ─────────────────────────────────────────────────────────────────

const DocumentShape = z
  .object({
    bomId: z.string().uuid(),
    hubId: z.string().min(1),
    name: z.string().min(1).max(200),
    variant: z.enum(BOM_VARIANTS),
    root: NodeShape,
    version: z.number().int().positive(),
    createdAt: z.string().datetime(),
  })
  .superRefine((doc, ctx) => {
    const stack: BOMNode[] = [doc.root];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (n.portionCount !== undefined && doc.variant !== "Recipe") {
        ctx.addIssue({ code: "custom", path: ["root"], message: `portionCount is only valid on Recipe BOMs (node ${n.nodeId})` });
      }
      if (n.labourMinutes !== undefined && doc.variant !== "JobCard") {
        ctx.addIssue({ code: "custom", path: ["root"], message: `labourMinutes is only valid on JobCard BOMs (node ${n.nodeId})` });
      }
      stack.push(...n.children);
    }
    if (doc.variant === "Recipe" && doc.root.portionCount === undefined) {
      ctx.addIssue({ code: "custom", path: ["root", "portionCount"], message: "Recipe root needs portionCount" });
    }
  });

export const BOMDocumentSchema = depthGuard((v) => (v as { root?: unknown } | null)?.root).pipe(DocumentShape);
export type BOMDocument = z.infer<typeof DocumentShape>;
