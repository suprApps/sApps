// Domain API (UI side): read the Hub's ERP data through its local API (hub-node uiServer.ts).
//
// The UI never reads erp.db. `connectHub` plugs in a DomainPort (an authenticated GET to this same
// origin); every answer is checked here with a strict schema, so a component only ever gets typed data.
// Without a port, every call returns `{ ok: false, reason: "not-connected" }`.
import { z } from "zod";

export type DomainPort = { get(path: string): Promise<unknown> };

let port: DomainPort | null = null;
export function setDomainPort(p: DomainPort | null): void {
  port = p;
}

/** Thrown by a port for a non-2xx answer. */
export class DomainHttpError extends Error {
  constructor(readonly status: number) {
    super(`DomainHttpError: ${status}`);
    this.name = "DomainHttpError";
  }
}

export type Result<T> = { ok: true; data: T } | { ok: false; reason: "not-connected" | "not-found" | "not-enabled" | "failed" };

async function getChecked<T>(path: string, schema: z.ZodType<T>): Promise<Result<T>> {
  if (!port) return { ok: false, reason: "not-connected" };
  try {
    const parsed = schema.safeParse(await port.get(path));
    return parsed.success ? { ok: true, data: parsed.data } : { ok: false, reason: "failed" };
  } catch (error) {
    if (error instanceof DomainHttpError && error.status === 404) return { ok: false, reason: "not-found" };
    if (error instanceof DomainHttpError && error.status === 403) return { ok: false, reason: "not-enabled" };
    return { ok: false, reason: "failed" };
  }
}

// ── P2I ──────────────────────────────────────────────────────────────────────

export const PLAN_STATUSES = ["draft", "active", "completed", "cancelled"] as const;
export const INVENTORY_REASONS = ["production", "purchase", "sale", "adjustment", "wastage"] as const;

export const PlanSummarySchema = z.strictObject({
  planId: z.string(),
  bomId: z.string(),
  bomName: z.string().nullable(),
  targetQty: z.number(),
  unit: z.string(),
  scheduledAt: z.string(),
  status: z.enum(PLAN_STATUSES),
  updatedAt: z.string(),
});
export type PlanSummary = z.infer<typeof PlanSummarySchema>;

export const PlanDetailSchema = PlanSummarySchema.extend({ createdAt: z.string(), bomVariant: z.string().nullable() });
export type PlanDetail = z.infer<typeof PlanDetailSchema>;

export const InventoryLogEntrySchema = z.strictObject({
  id: z.string(),
  sku: z.string(),
  description: z.string(),
  kind: z.enum(["receipt", "issue", "adjustment", "transfer"]),
  reason: z.enum(INVENTORY_REASONS),
  qty: z.number(),
  unit: z.string(),
  lotId: z.string().nullable(),
  sourceRef: z.string().nullable(),
  createdAt: z.string(),
});
export type InventoryLogEntry = z.infer<typeof InventoryLogEntrySchema>;

export const InventoryLogSchema = z.strictObject({
  entries: z.array(InventoryLogEntrySchema),
  lotTracking: z.boolean(),
  pendingChanges: z.number().int().nonnegative(),
});
export type InventoryLog = z.infer<typeof InventoryLogSchema>;

export const LotViewSchema = z.strictObject({
  lotId: z.string(),
  sku: z.string(),
  description: z.string(),
  quantity: z.number(),
  unit: z.string(),
  producedAt: z.string(),
  expiresAt: z.string().nullable(),
});
export type LotView = z.infer<typeof LotViewSchema>;

export type InventoryQuery = { sku?: string; lotId?: string; reason?: (typeof INVENTORY_REASONS)[number]; from?: string; to?: string };

const query = (params: Record<string, string | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  const s = q.toString();
  return s ? `?${s}` : "";
};
const seg = (id: string) => encodeURIComponent(id);

export const listProductionPlans = (status?: PlanSummary["status"]) =>
  getChecked(`/api/p2i/plans${query({ status })}`, z.strictObject({ plans: z.array(PlanSummarySchema) })).then(map((d) => d.plans));
export const getProductionPlan = (planId: string) =>
  getChecked(`/api/p2i/plans/${seg(planId)}`, z.strictObject({ plan: PlanDetailSchema })).then(map((d) => d.plan));
export const getInventoryLog = (q: InventoryQuery = {}) => getChecked(`/api/p2i/inventory${query(q)}`, InventoryLogSchema);
export const getLot = (lotId: string) =>
  getChecked(`/api/p2i/lots/${seg(lotId)}`, z.strictObject({ lot: LotViewSchema })).then(map((d) => d.lot));

function map<A, B>(f: (a: A) => B): (r: Result<A>) => Result<B> {
  return (r) => (r.ok ? { ok: true, data: f(r.data) } : r);
}

// ── BOM ──────────────────────────────────────────────────────────────────────

export const BOM_VARIANTS = ["Standard", "Recipe", "JobCard"] as const;

export const BomSummarySchema = z.strictObject({
  bomId: z.string(),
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
  cost: number;
  unpriced: boolean;
  substituted: boolean;
  portionCount?: number | undefined;
  labourMinutes?: number | undefined;
  children: BomTreeNode[];
};

/** Bounded depth (a stored BOM has at most 10 levels), so a hostile reply cannot recurse forever. */
const nodeAt = (depth: number): z.ZodType<BomTreeNode> =>
  z.strictObject({
    nodeId: z.string(),
    componentId: z.string(),
    quantity: z.number(),
    unit: z.string(),
    cost: z.number(),
    unpriced: z.boolean(),
    substituted: z.boolean(),
    portionCount: z.number().optional(),
    labourMinutes: z.number().optional(),
    children: depth >= 10 ? z.array(z.never()).max(0) : z.array(z.lazy(() => nodeAt(depth + 1))),
  });

export const BomViewSchema = z.strictObject({
  bomId: z.string(),
  name: z.string(),
  variant: z.enum(BOM_VARIANTS),
  version: z.number().int(),
  createdAt: z.string(),
  totalCost: z.number(),
  portionCost: z.number().nullable(),
  labourMinutes: z.number().nullable(),
  unpricedComponents: z.array(z.string()),
  tree: nodeAt(1),
});
export type BomView = z.infer<typeof BomViewSchema>;

export const listBoms = () => getChecked("/api/bom", z.strictObject({ boms: z.array(BomSummarySchema) })).then(map((d) => d.boms));
export const getBom = (bomId: string) => getChecked(`/api/bom/${seg(bomId)}`, z.strictObject({ bom: BomViewSchema })).then(map((d) => d.bom));
