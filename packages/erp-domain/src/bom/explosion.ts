/**
 * BOM structure rules: multi-level explosion, scrap/yield, cycle and unit checks,
 * and a costed roll-up. The one call a screen needs is `explodeBom` / `costBom`.
 *
 * Works on a flat catalogue (one definition per made item, parent -> components),
 * which is how a UI edits BOMs. Pure: no I/O, no clock. It never throws for bad
 * input; it returns `{ ok: false, code, errors }` instead.
 *
 * Rules
 *  - A definition makes `outputQuantity` of the parent per batch, at `yieldPct`
 *    (0 < y <= 1). Good output per batch = outputQuantity x yieldPct.
 *  - A component line needs `quantity` per batch, plus `scrapPct` (0 <= s < 1) lost
 *    on the way: gross need = quantity / (1 - scrapPct).
 *  - A component with its own definition is made (an assembly) and is exploded
 *    further; any other component is a raw material.
 *  - Units: a component line's unit must equal the unit of that component's own
 *    definition, and one component id may use only one unit across the catalogue.
 *  - Cycles: a component may not contain any of its ancestors, itself included.
 *  - Levels: root = 1, at most MAX_BOM_DEPTH.
 *  - Costs are integer minor units. Raw material cost = needed qty x unit cost; the
 *    total is rounded once at the end. A raw material with no price costs 0 and is
 *    listed in `unpricedComponents`.
 *
 * shortcut: quantities are rounded to 6 decimals, and the walk repeats a shared
 * sub-assembly once per use; upgrade to a topological pass if catalogues get huge.
 */

import { z } from "zod";
import { MAX_BOM_DEPTH } from "./schemas.js";

const qty = z.number().finite().positive();

export const BomComponentLineSchema = z.strictObject({
  componentId: z.string().min(1),
  quantity: qty,
  unit: z.string().min(1),
  /** Fraction lost to scrap (0.05 = 5%). */
  scrapPct: z.number().finite().min(0).lt(1).default(0),
});
export type BomComponentLine = z.infer<typeof BomComponentLineSchema>;

export const BomDefinitionSchema = z
  .strictObject({
    parentId: z.string().min(1),
    unit: z.string().min(1),
    outputQuantity: qty.default(1),
    /** Good output as a fraction of a batch (0.9 = 10% of each batch is lost). */
    yieldPct: z.number().finite().gt(0).max(1).default(1),
    components: z.array(BomComponentLineSchema).min(1),
  })
  .superRefine((d, ctx) => {
    const ids = d.components.map((c) => c.componentId);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: "custom", path: ["components"], message: `duplicate component under ${d.parentId}` });
    }
    if (ids.includes(d.parentId)) {
      ctx.addIssue({ code: "custom", path: ["components"], message: `${d.parentId} cannot contain itself` });
    }
  });
export type BomDefinition = z.infer<typeof BomDefinitionSchema>;

export const ExplodeBomInputSchema = z
  .strictObject({
    rootId: z.string().min(1),
    /** How many units of the root to build. */
    quantity: qty,
    definitions: z.array(BomDefinitionSchema).min(1),
  })
  .superRefine((v, ctx) => {
    const ids = v.definitions.map((d) => d.parentId);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: "custom", path: ["definitions"], message: "each parent may have only one definition" });
    }
  });
export type ExplodeBomInput = z.input<typeof ExplodeBomInputSchema>;

export const CostBomInputSchema = ExplodeBomInputSchema.safeExtend({
  /** Raw material id -> unit cost in minor units. */
  unitCostsMinor: z.record(z.string(), z.number().int().nonnegative()),
});
export type CostBomInput = z.input<typeof CostBomInputSchema>;

export const BomRequirementSchema = z.strictObject({
  componentId: z.string(),
  unit: z.string(),
  /** Total needed for the build, scrap and yield included. */
  requiredQuantity: z.number().finite(),
  /** Shallowest level it appears at (children of the root = 2). */
  level: z.number().int().positive(),
  kind: z.enum(["raw", "assembly"]),
});
export type BomRequirement = z.infer<typeof BomRequirementSchema>;

export const BomExplosionSchema = z.strictObject({
  rootId: z.string(),
  quantity: z.number().finite(),
  unit: z.string(),
  /** Raw materials and assemblies, sorted by level then id. */
  requirements: z.array(BomRequirementSchema),
});
export type BomExplosion = z.infer<typeof BomExplosionSchema>;

export const BomCostLineSchema = z.strictObject({
  componentId: z.string(),
  requiredQuantity: z.number().finite(),
  unitCostMinor: z.number().int().nonnegative().nullable(),
  costMinor: z.number().int().nonnegative(),
});
export type BomCostLine = z.infer<typeof BomCostLineSchema>;

export const BomCostedExplosionSchema = z.strictObject({
  explosion: BomExplosionSchema,
  /** One line per raw material. */
  lines: z.array(BomCostLineSchema),
  totalCostMinor: z.number().int().nonnegative(),
  /** totalCostMinor / quantity, rounded. */
  unitCostMinor: z.number().int().nonnegative(),
  unpricedComponents: z.array(z.string()),
});
export type BomCostedExplosion = z.infer<typeof BomCostedExplosionSchema>;

export type BomErrorCode = "invalid_input" | "unknown_root" | "cycle" | "unit_mismatch" | "too_deep";
export type BomFailure = { ok: false; code: BomErrorCode; errors: string[] };
export type ExplodeBomResult = { ok: true; explosion: BomExplosion } | BomFailure;
export type CostBomResult = { ok: true; costing: BomCostedExplosion } | BomFailure;

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const fail = (code: BomErrorCode, errors: string[]): BomFailure => ({ ok: false, code, errors });
const issues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".")}: ${i.message}`);

type Catalogue = ReadonlyMap<string, BomDefinition>;

/** Every unit conflict in the catalogue, as readable messages. */
function unitErrors(defs: readonly BomDefinition[]): string[] {
  const errors: string[] = [];
  const units = new Map<string, string>();
  const note = (id: string, unit: string, where: string) => {
    const seen = units.get(id);
    if (seen === undefined) units.set(id, unit);
    else if (seen !== unit) errors.push(`${id} is "${unit}" in ${where} but "${seen}" elsewhere`);
  };
  for (const d of defs) note(d.parentId, d.unit, `its own definition`);
  for (const d of defs) for (const c of d.components) note(c.componentId, c.unit, `${d.parentId}`);
  return errors;
}

/**
 * First cycle reachable from `rootId` as a path (a -> b -> a), or the deepest
 * level if there is none. Iterative so a hostile catalogue cannot blow the stack.
 */
function walkShape(cat: Catalogue, rootId: string): { cycle: string[] | null; depth: number } {
  let depth = 1;
  const path: string[] = [rootId];
  const onPath = new Set<string>([rootId]);
  const cleared = new Set<string>();
  const stack: Array<{ id: string; next: number }> = [{ id: rootId, next: 0 }];
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    const comps = cat.get(top.id)?.components ?? [];
    if (top.next >= comps.length) {
      stack.pop();
      path.pop();
      onPath.delete(top.id);
      cleared.add(top.id);
      continue;
    }
    const child = comps[top.next++]!.componentId;
    if (onPath.has(child)) return { cycle: [...path.slice(path.indexOf(child)), child], depth };
    if (cleared.has(child) || !cat.has(child)) {
      depth = Math.max(depth, path.length + 1);
      continue;
    }
    path.push(child);
    onPath.add(child);
    depth = Math.max(depth, path.length);
    stack.push({ id: child, next: 0 });
  }
  return { cycle: null, depth };
}

/** Check the catalogue structure from a root: cycles, units, depth. */
export function validateBomStructure(input: unknown): { ok: true } | BomFailure {
  const parsed = ExplodeBomInputSchema.safeParse(input);
  if (!parsed.success) return fail("invalid_input", issues(parsed.error));
  const checked = checkStructure(parsed.data);
  return checked.ok ? { ok: true } : checked;
}

function checkStructure(data: z.output<typeof ExplodeBomInputSchema>): { ok: true; cat: Catalogue } | BomFailure {
  const cat: Catalogue = new Map(data.definitions.map((d) => [d.parentId, d]));
  if (!cat.has(data.rootId)) return fail("unknown_root", [`${data.rootId} has no BOM definition`]);
  const units = unitErrors(data.definitions);
  if (units.length > 0) return fail("unit_mismatch", units);
  const { cycle, depth } = walkShape(cat, data.rootId);
  if (cycle) return fail("cycle", [`cycle: ${cycle.join(" -> ")}`]);
  if (depth > MAX_BOM_DEPTH) return fail("too_deep", [`BOM is ${depth} levels deep; the limit is ${MAX_BOM_DEPTH}`]);
  return { ok: true, cat };
}

function explode(cat: Catalogue, rootId: string, quantity: number): BomExplosion {
  const found = new Map<string, BomRequirement>();
  const visit = (id: string, needed: number, level: number) => {
    const def = cat.get(id)!;
    const batches = needed / (def.outputQuantity * def.yieldPct);
    for (const c of def.components) {
      const gross = (batches * c.quantity) / (1 - c.scrapPct);
      const kind = cat.has(c.componentId) ? "assembly" : "raw";
      const prev = found.get(c.componentId);
      found.set(c.componentId, {
        componentId: c.componentId,
        unit: c.unit,
        requiredQuantity: (prev?.requiredQuantity ?? 0) + gross,
        level: Math.min(prev?.level ?? level + 1, level + 1),
        kind,
      });
      if (kind === "assembly") visit(c.componentId, gross, level + 1);
    }
  };
  visit(rootId, quantity, 1);
  const requirements = [...found.values()]
    .map((r) => ({ ...r, requiredQuantity: round6(r.requiredQuantity) }))
    .sort((a, b) => a.level - b.level || a.componentId.localeCompare(b.componentId));
  return { rootId, quantity, unit: cat.get(rootId)!.unit, requirements };
}

/** Validate, then explode a build quantity into total component requirements. */
export function explodeBom(input: unknown): ExplodeBomResult {
  const parsed = ExplodeBomInputSchema.safeParse(input);
  if (!parsed.success) return fail("invalid_input", issues(parsed.error));
  const checked = checkStructure(parsed.data);
  if (!checked.ok) return checked;
  return { ok: true, explosion: BomExplosionSchema.parse(explode(checked.cat, parsed.data.rootId, parsed.data.quantity)) };
}

/** Explode, then cost the raw materials from `unitCostsMinor`. */
export function costBom(input: unknown): CostBomResult {
  const parsed = CostBomInputSchema.safeParse(input);
  if (!parsed.success) return fail("invalid_input", issues(parsed.error));
  const checked = checkStructure(parsed.data);
  if (!checked.ok) return checked;
  const explosion = explode(checked.cat, parsed.data.rootId, parsed.data.quantity);

  const lines: BomCostLine[] = [];
  const unpriced: string[] = [];
  let exact = 0;
  for (const r of explosion.requirements) {
    if (r.kind !== "raw") continue;
    const unitCostMinor = parsed.data.unitCostsMinor[r.componentId] ?? null;
    if (unitCostMinor === null) unpriced.push(r.componentId);
    const cost = r.requiredQuantity * (unitCostMinor ?? 0);
    exact += cost;
    lines.push({ componentId: r.componentId, requiredQuantity: r.requiredQuantity, unitCostMinor, costMinor: Math.round(cost) });
  }
  const totalCostMinor = Math.round(exact);
  return {
    ok: true,
    costing: BomCostedExplosionSchema.parse({
      explosion,
      lines,
      totalCostMinor,
      unitCostMinor: Math.round(exact / parsed.data.quantity),
      unpricedComponents: unpriced.sort(),
    }),
  };
}
