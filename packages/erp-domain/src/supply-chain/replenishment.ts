/**
 * Replenishment rules: turn open stock_short order exceptions into purchase suggestions.
 * Read-only. It never creates a purchase order: the caller decides what to buy.
 * Nothing here throws on bad data: a bad input returns `{ ok: false }`.
 *
 * Per item (SKU at one Hub):
 *   available = on hand - held by reservations
 *   incoming  = open PO quantity (status pending or acknowledged) - already received
 *   shortfall = max(0, demand - available - incoming)       demand = lines of orders with an open stock_short exception
 *   target    = demand + max(reorderPoint, safetyStock)
 *   suggested = ceil((target - available - incoming) / MOQ) * MOQ, when the item is short or below its reorder point
 */

import { and, eq, inArray, sum } from "drizzle-orm";
import { z } from "zod";
import type { ErpDb } from "../db/client.js";
import {
  grnLines, inventory, orderExceptions, purchaseOrderLines, purchaseOrders, salesOrderLines, salesOrders,
  stockReservations,
} from "../db/schema.js";
import { RECEIVABLE_STATUSES } from "../procure-to-pay/rules.js";

const sku = z.string().min(1).max(200);
const qty = z.number().finite().min(0);

/** Per-item typed inputs for reordering. */
export const ReplenishmentPolicySchema = z.strictObject({
  sku,
  /** Reorder when stock after demand (available + incoming - demand) falls below this. */
  reorderPoint: qty,
  /** Stock to keep on top of demand. */
  safetyStock: qty,
  /** Minimum order quantity. Orders are rounded up to a multiple of it. */
  minOrderQty: z.number().finite().positive(),
  /** Days from placing a PO to goods arriving. */
  leadTimeDays: z.number().int().min(0).max(730),
});
export type ReplenishmentPolicy = z.infer<typeof ReplenishmentPolicySchema>;

export const PlanReplenishmentInputSchema = z.strictObject({
  hubId: z.string().min(1).max(200),
  policies: z.array(ReplenishmentPolicySchema).max(5000)
    .refine((p) => new Set(p.map((x) => x.sku)).size === p.length, { message: "policies must have one entry per sku" }),
  /** The planning time. Default: now. */
  asOf: z.string().datetime().optional(),
});
export type PlanReplenishmentInput = z.infer<typeof PlanReplenishmentInputSchema>;

export const ReplenishmentSuggestionSchema = z.strictObject({
  sku,
  inventoryId: z.string().min(1),
  reason: z.enum(["shortage", "reorder_point"]),
  demand: qty,
  onHand: z.number().finite(),
  reserved: qty,
  available: z.number().finite(),
  incoming: qty,
  shortfall: qty,
  suggestedQty: z.number().finite().positive(),
  /** Place the PO by this time (the planning time). */
  orderByDate: z.string().datetime(),
  /** Earliest arrival if ordered at orderByDate: orderByDate + lead time. */
  needByDate: z.string().datetime(),
  /** Orders with an open stock_short exception that draw on this item. */
  orderIds: z.array(z.string().min(1)),
});
export type ReplenishmentSuggestion = z.infer<typeof ReplenishmentSuggestionSchema>;

export const PlanReplenishmentResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    suggestions: z.array(ReplenishmentSuggestionSchema),
    /** Items that could not be planned: no policy, or no inventory item at this Hub. */
    skipped: z.array(z.strictObject({ sku, reason: z.enum(["no_policy", "no_inventory_item"]) })),
  }),
  z.strictObject({ ok: z.literal(false), code: z.literal("invalid_input"), errors: z.array(z.string()) }),
]);
export type PlanReplenishmentResult = z.infer<typeof PlanReplenishmentResultSchema>;

const EPS = 1e-9;

/** The pure maths for one item. `suggestedQty` is 0 when nothing needs ordering. */
export function computeReplenishment(
  f: { demand: number; available: number; incoming: number },
  policy: Pick<ReplenishmentPolicy, "reorderPoint" | "safetyStock" | "minOrderQty">,
): { shortfall: number; reason: "shortage" | "reorder_point" | undefined; suggestedQty: number } {
  const shortfall = Math.max(0, f.demand - f.available - f.incoming);
  const floor = Math.max(policy.reorderPoint, policy.safetyStock);
  const reason = shortfall > EPS ? "shortage" : f.available + f.incoming - f.demand < floor - EPS ? "reorder_point" : undefined;
  if (!reason) return { shortfall, reason, suggestedQty: 0 };
  const raw = f.demand + floor - f.available - f.incoming;
  return { shortfall, reason, suggestedQty: raw > EPS ? Math.ceil(raw / policy.minOrderQty - EPS) * policy.minOrderQty : 0 };
}

/** Held stock per inventory item: the sum of `reserved` on its reservations. */
export function heldByInventory(db: ErpDb, inventoryIds: string[]): Map<string, number> {
  if (inventoryIds.length === 0) return new Map();
  const rows = db.select({ id: stockReservations.inventoryId, q: sum(stockReservations.reserved) }).from(stockReservations)
    .where(inArray(stockReservations.inventoryId, inventoryIds)).groupBy(stockReservations.inventoryId).all();
  return new Map(rows.map((r) => [r.id, Number(r.q ?? 0)]));
}

/** Quantity still to arrive on open POs (pending or acknowledged) at the Hub, per SKU. */
export function incomingBySku(db: ErpDb, hubId: string, skus: string[]): Map<string, number> {
  const out = new Map<string, number>();
  if (skus.length === 0) return out;
  const lines = db.select({ id: purchaseOrderLines.id, sku: purchaseOrderLines.sku, quantity: purchaseOrderLines.quantity })
    .from(purchaseOrderLines).innerJoin(purchaseOrders, eq(purchaseOrderLines.poId, purchaseOrders.id))
    .where(and(eq(purchaseOrders.hubId, hubId), inArray(purchaseOrders.status, [...RECEIVABLE_STATUSES]), inArray(purchaseOrderLines.sku, skus))).all();
  if (lines.length === 0) return out;
  const got = db.select({ id: grnLines.poLineId, q: sum(grnLines.received) }).from(grnLines)
    .where(inArray(grnLines.poLineId, lines.map((l) => l.id))).groupBy(grnLines.poLineId).all();
  const received = new Map(got.map((g) => [g.id, Number(g.q ?? 0)]));
  for (const l of lines) out.set(l.sku, (out.get(l.sku) ?? 0) + Math.max(0, l.quantity - (received.get(l.id) ?? 0)));
  return out;
}

/**
 * Compute purchase suggestions for one Hub from open stock_short exceptions, inventory,
 * reservations and open POs. Suggestions only; no PO is created.
 * shortcut: orders carry no promised date, so need-by is orderBy + lead time; add a due date to orders to plan against it.
 */
export function planReplenishment(db: ErpDb, input: unknown): PlanReplenishmentResult {
  const parsed = PlanReplenishmentInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, code: "invalid_input", errors: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  }
  const { hubId, policies, asOf } = parsed.data;
  const at = new Date(asOf ?? new Date().toISOString());

  // Demand: lines of draft orders at this Hub that hold an open stock_short exception.
  const rows = db.select({ orderId: salesOrders.id, sku: salesOrderLines.sku, quantity: salesOrderLines.quantity })
    .from(orderExceptions)
    .innerJoin(salesOrders, eq(orderExceptions.orderId, salesOrders.id))
    .innerJoin(salesOrderLines, eq(salesOrderLines.orderId, salesOrders.id))
    .where(and(eq(orderExceptions.state, "stock_short"), eq(orderExceptions.status, "open"), eq(salesOrders.hubId, hubId), eq(salesOrders.status, "draft")))
    .all();
  const demand = new Map<string, number>();
  const orders = new Map<string, Set<string>>();
  for (const r of rows) {
    demand.set(r.sku, (demand.get(r.sku) ?? 0) + r.quantity);
    (orders.get(r.sku) ?? orders.set(r.sku, new Set()).get(r.sku)!).add(r.orderId);
  }

  const policyBySku = new Map(policies.map((p) => [p.sku, p]));
  const skus = [...new Set([...demand.keys(), ...policyBySku.keys()])].sort();
  const items = skus.length === 0 ? [] : db.select().from(inventory).where(and(eq(inventory.hubId, hubId), inArray(inventory.sku, skus))).all();
  const itemBySku = new Map(items.map((i) => [i.sku, i]));
  const held = heldByInventory(db, items.map((i) => i.id));
  const incoming = incomingBySku(db, hubId, skus);

  const suggestions: ReplenishmentSuggestion[] = [];
  const skipped: Array<{ sku: string; reason: "no_policy" | "no_inventory_item" }> = [];
  for (const s of skus) {
    const policy = policyBySku.get(s);
    const item = itemBySku.get(s);
    if (!policy) { skipped.push({ sku: s, reason: "no_policy" }); continue; }
    if (!item) { skipped.push({ sku: s, reason: "no_inventory_item" }); continue; }
    const reserved = held.get(item.id) ?? 0;
    const available = item.qtyOnHand - reserved;
    const d = demand.get(s) ?? 0;
    const inc = incoming.get(s) ?? 0;
    const r = computeReplenishment({ demand: d, available, incoming: inc }, policy);
    if (!r.reason || r.suggestedQty <= 0) continue;
    suggestions.push({
      sku: s, inventoryId: item.id, reason: r.reason, demand: d, onHand: item.qtyOnHand, reserved, available,
      incoming: inc, shortfall: r.shortfall, suggestedQty: r.suggestedQty,
      orderByDate: at.toISOString(),
      needByDate: new Date(at.getTime() + policy.leadTimeDays * 86_400_000).toISOString(),
      orderIds: [...(orders.get(s) ?? [])].sort(),
    });
  }
  return { ok: true, suggestions, skipped };
}
