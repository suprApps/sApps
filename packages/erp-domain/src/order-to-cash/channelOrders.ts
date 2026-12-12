/**
 * Channel order contract. An order from a sales channel (web shop, marketplace, POS, EDI, B2B)
 * arrives as a ChannelOrder and becomes a draft sales order. The pair (channel, externalRef) is
 * stored on the order and is unique, so a repeated delivery returns the order already made.
 * Never throws on bad data: a failure is returned with a code. The adapter that talks to the
 * channel is transport and lives elsewhere.
 */

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { ErpDb } from "../db/client.js";
import { inventory, salesOrders } from "../db/schema.js";
import { createSalesOrder } from "./rules.js";
import { CHANNEL_KINDS, type AnySalesOrder } from "./schemas.js";
import { loadSalesOrder, saveSalesOrder } from "./service.js";

const text = z.string().min(1).max(200);
const minor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** One line: name the item by `sku` or by inventory `itemId`, not both. Price is integer minor units. */
export const ChannelOrderLineSchema = z.strictObject({
  sku: text.optional(),
  itemId: text.optional(),
  description: text.optional(),
  quantity: z.number().finite().positive(),
  unitPriceMinor: minor,
}).refine((l) => (l.sku === undefined) !== (l.itemId === undefined), {
  message: "give either sku or itemId", path: ["sku"],
});

export const ChannelOrderSchema = z.strictObject({
  channel: z.strictObject({ id: text, kind: z.enum(CHANNEL_KINDS) }),
  externalRef: text,
  hubId: text, // the selling Hub
  customer: z.strictObject({ ref: text, did: z.string().startsWith("did:").min(9).optional() }),
  currency: z.string().regex(/^[A-Z]{3}$/),
  lines: z.array(ChannelOrderLineSchema).min(1),
  receivedAt: z.string().datetime(),
});
export type ChannelOrder = z.infer<typeof ChannelOrderSchema>;

export type AcceptChannelOrderResult =
  | { ok: true; created: boolean; orderId: string; order: AnySalesOrder }
  | { ok: false; code: "invalid_input" | "unknown_item" | "accept_failed"; errors: string[] };

export type AcceptChannelOrderDeps = {
  newId?: () => string;
  /** Reject a line whose `sku` has no inventory item in the Hub. Default false: a service line has none. */
  knownSkusOnly?: boolean;
};

function findExisting(db: ErpDb, channel: string, externalRef: string): string | undefined {
  return db.select({ id: salesOrders.id }).from(salesOrders)
    .where(and(eq(salesOrders.channel, channel), eq(salesOrders.externalRef, externalRef))).get()?.id;
}

const isUniqueViolation = (e: unknown): boolean =>
  typeof e === "object" && e !== null && String((e as { code?: unknown }).code).startsWith("SQLITE_CONSTRAINT");

/**
 * Turn a channel order into a draft sales order. A repeated (channel, externalRef) returns the
 * order already stored with created:false. A concurrent duplicate loses at the unique index and
 * gets the winner's order the same way.
 */
export function acceptChannelOrder(db: ErpDb, input: unknown, deps: AcceptChannelOrderDeps = {}): AcceptChannelOrderResult {
  const parsed = ChannelOrderSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, code: "invalid_input", errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
  }
  const co = parsed.data;
  const existing = (): AcceptChannelOrderResult | undefined => {
    const id = findExisting(db, co.channel.id, co.externalRef);
    return id === undefined ? undefined : { ok: true, created: false, orderId: id, order: loadSalesOrder(db, id) };
  };
  const seen = existing();
  if (seen) return seen;

  // Resolve each line to a sku. An itemId must be an inventory item of this Hub.
  const ids = [...new Set(co.lines.flatMap((l) => (l.itemId === undefined ? [] : [l.itemId])))];
  const skuById = new Map(ids.length === 0 ? [] : db.select({ id: inventory.id, sku: inventory.sku }).from(inventory)
    .where(and(eq(inventory.hubId, co.hubId), inArray(inventory.id, ids))).all().map((r) => [r.id, r.sku]));
  const skus = [...new Set(co.lines.flatMap((l) => (l.sku === undefined ? [] : [l.sku])))];
  const knownSkus = new Set(!deps.knownSkusOnly || skus.length === 0 ? [] : db.select({ sku: inventory.sku }).from(inventory)
    .where(and(eq(inventory.hubId, co.hubId), inArray(inventory.sku, skus))).all().map((r) => r.sku));
  const unknown = [
    ...ids.filter((i) => !skuById.has(i)).map((i) => `itemId ${i}`),
    ...(deps.knownSkusOnly ? skus.filter((s) => !knownSkus.has(s)).map((s) => `sku ${s}`) : []),
  ];
  if (unknown.length > 0) return { ok: false, code: "unknown_item", errors: unknown.map((u) => `unknown item: ${u}`) };

  const newId = deps.newId ?? randomUUID;
  try {
    const order = createSalesOrder({
      id: newId(), hubId: co.hubId, customerRef: co.customer.ref,
      ...(co.customer.did ? { customerDid: co.customer.did } : {}),
      channel: co.channel.id, channelKind: co.channel.kind, externalRef: co.externalRef,
      currency: co.currency, now: new Date(co.receivedAt),
      lines: co.lines.map((l) => {
        const sku = (l.sku ?? skuById.get(l.itemId!))!;
        return { id: newId(), sku, description: l.description ?? sku, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor };
      }),
    });
    saveSalesOrder(db, order);
    return { ok: true, created: true, orderId: order.id, order };
  } catch (err) {
    // A concurrent submit stored the same (channel, externalRef) first: return that order.
    if (isUniqueViolation(err)) {
      const won = existing();
      if (won) return won;
    }
    return { ok: false, code: "accept_failed", errors: [err instanceof Error ? err.message : String(err)] };
  }
}
