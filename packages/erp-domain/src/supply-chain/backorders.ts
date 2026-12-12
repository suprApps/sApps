/**
 * Backorders: a short order line waits for stock, and goods receipt (GRN) marks it ready.
 * open -> ready (stock is there) -> fulfilled (the order is confirmed). One per order line.
 * A ready backorder does not reserve stock. Re-run runOrderToCash for the order: it confirms
 * through the normal path (confirmOrder), then call fulfilBackorder to close the record.
 * Nothing here throws on bad data: a bad input or unknown order returns `{ ok: false }`.
 *
 * shortcut: readiness is per line and first come first served per item; an order with one ready
 * and one open line stays unconfirmable until both are ready. Add order-level allocation if that matters.
 */

import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { ErpDb } from "../db/client.js";
import { backorders, inventory, purchaseOrders, salesOrderLines, salesOrders } from "../db/schema.js";
import { receiveGoods, type ReceiveDeps } from "../procure-to-pay/service.js";
import { heldByInventory } from "./replenishment.js";

const stamp = z.string().datetime();
const id = z.string().min(1).max(200);

export const BACKORDER_STATUSES = ["open", "ready", "fulfilled"] as const;

export const BackorderSchema = z.strictObject({
  id, orderId: id, orderLineId: id, hubId: id, sku: id, inventoryId: id,
  quantity: z.number().finite().positive(),
  status: z.enum(BACKORDER_STATUSES),
  createdAt: stamp,
  readyAt: stamp.nullable(),
  readyByGrnId: id.nullable(),
  fulfilledAt: stamp.nullable(),
}).refine((b) => (b.status === "open") === (b.readyAt === null) && (b.status === "fulfilled") === (b.fulfilledAt !== null), {
  message: "readyAt is set once ready; fulfilledAt only when fulfilled",
});
export type Backorder = z.infer<typeof BackorderSchema>;

export const CreateBackorderInputSchema = z.strictObject({ orderId: id });
export const FulfilBackorderInputSchema = z.strictObject({ orderId: id });

type Fail<C extends string> = { ok: false; code: C; errors: string[] };
const issues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
const toBackorder = (row: typeof backorders.$inferSelect): Backorder => BackorderSchema.parse(row);

export type CreateBackorderResult =
  | { ok: true; created: Backorder[]; existing: Backorder[] }
  | Fail<"invalid_input" | "order_not_found" | "order_not_draft" | "not_short">;

/**
 * Record a backorder for every line of a draft order whose inventory item cannot cover the order
 * (on hand - held < the order's total need for that item). Lines that already have one are returned
 * as `existing`: a repeat creates nothing.
 */
export function createBackorder(db: ErpDb, input: unknown, deps: { now?: Date; newId?: () => string } = {}): CreateBackorderResult {
  const parsed = CreateBackorderInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_input", errors: issues(parsed.error) };
  const { orderId } = parsed.data;
  const at = (deps.now ?? new Date()).toISOString();
  return db.transaction((tx) => {
    const order = tx.select().from(salesOrders).where(eq(salesOrders.id, orderId)).get();
    if (!order) return { ok: false, code: "order_not_found", errors: [`order ${orderId} not found`] } as const;
    if (order.status !== "draft") return { ok: false, code: "order_not_draft", errors: [`order ${orderId} is '${order.status}'`] } as const;
    const lines = tx.select().from(salesOrderLines).where(eq(salesOrderLines.orderId, orderId)).orderBy(asc(salesOrderLines.position)).all();
    const items = tx.select().from(inventory)
      .where(and(eq(inventory.hubId, order.hubId), inArray(inventory.sku, [...new Set(lines.map((l) => l.sku))]))).all();
    const itemBySku = new Map(items.map((i) => [i.sku, i]));
    const held = heldByInventory(tx as unknown as ErpDb, items.map((i) => i.id));
    const need = new Map<string, number>();
    for (const l of lines) {
      const item = itemBySku.get(l.sku);
      if (item) need.set(item.id, (need.get(item.id) ?? 0) + l.quantity);
    }
    const shortIds = new Set(items.filter((i) => i.qtyOnHand - (held.get(i.id) ?? 0) < (need.get(i.id) ?? 0) - 1e-9).map((i) => i.id));
    const shortLines = lines.filter((l) => shortIds.has(itemBySku.get(l.sku)?.id ?? ""));
    if (shortLines.length === 0) return { ok: false, code: "not_short", errors: [`order ${orderId} has no short line`] } as const;

    const created: Backorder[] = [];
    const existing: Backorder[] = [];
    for (const l of shortLines) {
      const had = tx.select().from(backorders).where(eq(backorders.orderLineId, l.id)).get();
      if (had) { existing.push(toBackorder(had)); continue; }
      created.push(toBackorder(tx.insert(backorders).values({
        id: (deps.newId ?? randomUUID)(), orderId, orderLineId: l.id, hubId: order.hubId, sku: l.sku,
        inventoryId: itemBySku.get(l.sku)!.id, quantity: l.quantity, status: "open", createdAt: at,
      }).returning().get()));
    }
    return { ok: true, created, existing } as const;
  });
}

/** Backorders, oldest first. Optionally one status, one order or one Hub. */
export function listBackorders(db: ErpDb, filter: { status?: Backorder["status"]; orderId?: string; hubId?: string } = {}): Backorder[] {
  return db.select().from(backorders)
    .where(and(
      filter.status ? eq(backorders.status, filter.status) : undefined,
      filter.orderId ? eq(backorders.orderId, filter.orderId) : undefined,
      filter.hubId ? eq(backorders.hubId, filter.hubId) : undefined,
    ))
    .orderBy(asc(backorders.createdAt), asc(backorders.id)).all().map(toBackorder);
}

/**
 * The GRN rule. After stock arrives at a Hub, open backorders become ready in the order they were
 * created, while the free stock (on hand - held - already-ready backorders) covers them.
 */
export function markBackordersReady(db: ErpDb, hubId: string, deps: { now?: Date; grnId?: string } = {}): Backorder[] {
  const at = (deps.now ?? new Date()).toISOString();
  return db.transaction((tx) => {
    const pending = tx.select().from(backorders).where(and(eq(backorders.hubId, hubId), eq(backorders.status, "open")))
      .orderBy(asc(backorders.createdAt), asc(backorders.id)).all();
    if (pending.length === 0) return [];
    const ids = [...new Set(pending.map((b) => b.inventoryId))];
    const held = heldByInventory(tx as unknown as ErpDb, ids);
    const free = new Map<string, number>();
    for (const i of tx.select().from(inventory).where(inArray(inventory.id, ids)).all()) free.set(i.id, i.qtyOnHand - (held.get(i.id) ?? 0));
    for (const b of tx.select().from(backorders).where(and(inArray(backorders.inventoryId, ids), eq(backorders.status, "ready"))).all()) {
      free.set(b.inventoryId, (free.get(b.inventoryId) ?? 0) - b.quantity);
    }
    const ready: Backorder[] = [];
    for (const b of pending) {
      const left = free.get(b.inventoryId) ?? 0;
      if (left < b.quantity - 1e-9) continue;
      free.set(b.inventoryId, left - b.quantity);
      ready.push(toBackorder(tx.update(backorders)
        .set({ status: "ready", readyAt: at, readyByGrnId: deps.grnId ?? null }).where(eq(backorders.id, b.id)).returning().get()));
    }
    return ready;
  });
}

export type ReceiveForBackordersResult =
  | { ok: true; grnId: string; poStatus: string; ready: Backorder[] }
  | Fail<"receipt_failed">;

/**
 * Receive goods with the existing receiveGoods (stock, GRN and PO status as usual), then mark the
 * matching backorders at the PO's Hub ready. A rejected receipt returns `{ ok: false }`, nothing changes.
 */
export function receiveGoodsForBackorders(db: ErpDb, grnInput: unknown, deps: ReceiveDeps): ReceiveForBackordersResult {
  let r: ReturnType<typeof receiveGoods>;
  try { r = receiveGoods(db, grnInput, deps); } catch (err) {
    return { ok: false, code: "receipt_failed", errors: [err instanceof Error ? err.message : String(err)] };
  }
  const po = db.select({ hubId: purchaseOrders.hubId }).from(purchaseOrders).where(eq(purchaseOrders.id, r.grn.poId)).get()!;
  const ready = markBackordersReady(db, po.hubId, { grnId: r.grn.id, ...(deps.now ? { now: deps.now } : {}) });
  return { ok: true, grnId: r.grn.id, poStatus: r.poStatus, ready };
}

export type FulfilBackorderResult =
  | { ok: true; fulfilled: Backorder[] }
  | Fail<"invalid_input" | "order_not_found" | "not_confirmed" | "nothing_ready">;

/** Close the ready backorders of an order once the order is confirmed (no longer a draft). */
export function fulfilBackorder(db: ErpDb, input: unknown, deps: { now?: Date } = {}): FulfilBackorderResult {
  const parsed = FulfilBackorderInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_input", errors: issues(parsed.error) };
  const { orderId } = parsed.data;
  return db.transaction((tx) => {
    const order = tx.select({ status: salesOrders.status }).from(salesOrders).where(eq(salesOrders.id, orderId)).get();
    if (!order) return { ok: false, code: "order_not_found", errors: [`order ${orderId} not found`] } as const;
    if (order.status === "draft" || order.status === "cancelled") {
      return { ok: false, code: "not_confirmed", errors: [`order ${orderId} is '${order.status}'`] } as const;
    }
    const rows = tx.update(backorders).set({ status: "fulfilled", fulfilledAt: (deps.now ?? new Date()).toISOString() })
      .where(and(eq(backorders.orderId, orderId), eq(backorders.status, "ready"))).returning().all();
    if (rows.length === 0) return { ok: false, code: "nothing_ready", errors: [`order ${orderId} has no ready backorder`] } as const;
    return { ok: true, fulfilled: rows.map(toBackorder) } as const;
  });
}
