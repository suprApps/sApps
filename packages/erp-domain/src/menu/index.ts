/**
 * Menu and guest orders (TASK-UI-031, EatOut).
 *
 * Owner side: the Eatery's menu items (add, edit, mark unavailable; never deleted, so past orders
 * keep their names). Public side: `publicMenu`, a fixed projection (name, description, category,
 * price, availability; nothing else), and `placeGuestOrder`, which prices the order from the stored
 * menu (never from the request), stores it as a draft sales order whose customer_ref is the order's
 * reference, and keeps the guest's name and phone in guest_orders for the Hub's own users only.
 */
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Vertical } from "@sapps/shared-schemas";
import type { ErpDb } from "../db/client.js";
import { guestOrders, menuItems, salesOrders } from "../db/schema.js";
import { createSalesOrder } from "../order-to-cash/rules.js";
import { confirmOrder, saveSalesOrder } from "../order-to-cash/service.js";
import { lineTotalMinor } from "../procure-to-pay/schemas.js";


const MAX_PRICE_MINOR = 10_000_000; // R 100 000 per item
const text = (max: number) => z.string().trim().max(max);

const FIELDS = {
  name: text(100).min(1),
  description: text(500),
  category: text(50).min(1).nullable(),
  priceMinor: z.number().int().min(0).max(MAX_PRICE_MINOR),
  available: z.boolean(),
  position: z.number().int().min(0).max(10_000),
};

export const MenuItemInputSchema = z.strictObject({
  ...FIELDS,
  description: FIELDS.description.default(""),
  category: FIELDS.category.default(null),
  available: FIELDS.available.default(true),
  position: FIELDS.position.default(0),
});
export type MenuItemInput = z.input<typeof MenuItemInputSchema>;

/** An edit: only the fields given change (no defaults, so nothing else is reset). */
export const MenuItemPatchSchema = z.strictObject({
  name: FIELDS.name.optional(),
  description: FIELDS.description.optional(),
  category: FIELDS.category.optional(),
  priceMinor: FIELDS.priceMinor.optional(),
  available: FIELDS.available.optional(),
  position: FIELDS.position.optional(),
}).refine((p) => Object.values(p).some((v) => v !== undefined), { message: "change at least one field" });

export const MenuItemSchema = z.strictObject({
  itemId: z.uuid(),
  name: z.string(),
  description: z.string(),
  category: z.string().nullable(),
  priceMinor: z.number().int(),
  currency: z.string(),
  available: z.boolean(),
  position: z.number().int(),
  updatedAt: z.string(),
});
export type MenuItem = z.infer<typeof MenuItemSchema>;

/** What a guest sees. Nothing else ever leaves the Hub through the public menu. */
export const PublicMenuItemSchema = MenuItemSchema.omit({ position: true, updatedAt: true });
export type PublicMenuItem = z.infer<typeof PublicMenuItemSchema>;

export const GuestOrderRequestSchema = z.strictObject({
  guestName: text(80).min(1),
  guestPhone: z.string().trim().regex(/^\+?[0-9 ()-]{6,20}$/, "a phone number of 6 to 20 digits"),
  note: text(200).optional(),
  lines: z.array(z.strictObject({ itemId: z.uuid(), quantity: z.number().int().min(1).max(20) })).min(1).max(30)
    .refine((ls) => new Set(ls.map((l) => l.itemId)).size === ls.length, { message: "each item once; use the quantity" }),
});
export type GuestOrderRequest = z.input<typeof GuestOrderRequestSchema>;

export type GuestOrderReceipt = {
  reference: string;
  /** Secret: lets the guest (and only the guest) check whether the order was accepted. Not stored. */
  statusToken: string;
  currency: string;
  totalMinor: number;
  lines: { name: string; quantity: number; unitPriceMinor: number; lineTotalMinor: number }[];
  createdAt: string;
};

export class MenuItemNotFound extends Error {
  constructor(public readonly itemId: string) {
    super(`MenuItemNotFound: ${itemId}`);
    this.name = "MenuItemNotFound";
  }
}

/** A guest order the Hub will not take; `reason` is safe to show the guest. */
export class GuestOrderRefused extends Error {
  constructor(public readonly reason: string) {
    super(`GuestOrderRefused: ${reason}`);
    this.name = "GuestOrderRefused";
  }
}

type Row = typeof menuItems.$inferSelect;
const toItem = (r: Row): MenuItem => ({
  itemId: r.id, name: r.name, description: r.description, category: r.category, priceMinor: r.priceMinor,
  currency: r.currency, available: r.available, position: r.position, updatedAt: r.updatedAt,
});

// ── Owner side ───────────────────────────────────────────────────────────────

export function listMenu(db: ErpDb, hubId: string): MenuItem[] {
  return db.select().from(menuItems).where(eq(menuItems.hubId, hubId)).orderBy(asc(menuItems.position), asc(menuItems.name), asc(menuItems.id)).limit(500).all().map(toItem);
}

export function addMenuItem(db: ErpDb, hubId: string, input: unknown, deps: { newId?: () => string; now?: Date } = {}): MenuItem {
  const i = MenuItemInputSchema.parse(input);
  const at = (deps.now ?? new Date()).toISOString();
  const row = { id: (deps.newId ?? randomUUID)(), hubId, ...i, currency: "ZAR", createdAt: at, updatedAt: at };
  db.insert(menuItems).values(row).run();
  return toItem(row);
}

export function updateMenuItem(db: ErpDb, hubId: string, itemId: string, patch: unknown, deps: { now?: Date } = {}): MenuItem {
  const p = MenuItemPatchSchema.parse(patch);
  if (!z.uuid().safeParse(itemId).success) throw new MenuItemNotFound(itemId);
  const at = (deps.now ?? new Date()).toISOString();
  const changed = db.update(menuItems).set({ ...p, updatedAt: at })
    .where(and(eq(menuItems.id, itemId), eq(menuItems.hubId, hubId))).run().changes;
  if (changed !== 1) throw new MenuItemNotFound(itemId);
  return toItem(db.select().from(menuItems).where(eq(menuItems.id, itemId)).get()!);
}

// ── Public side ──────────────────────────────────────────────────────────────

/** The guest's menu: every item, with only the public fields. */
export function publicMenu(db: ErpDb, hubId: string): PublicMenuItem[] {
  return listMenu(db, hubId).map((m) => PublicMenuItemSchema.parse({
    itemId: m.itemId, name: m.name, description: m.description, category: m.category,
    priceMinor: m.priceMinor, currency: m.currency, available: m.available,
  }));
}

const REF_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O, 1/I/L

/** Pure: a reference a guest can read out on the phone, e.g. "EO-7K2Q9M". */
export function guestReference(nextIndex: (max: number) => number): string {
  let s = "";
  for (let i = 0; i < 6; i++) s += REF_ALPHABET[nextIndex(REF_ALPHABET.length)];
  return `EO-${s}`;
}

/**
 * Pure: price a guest's request from the menu. Throws GuestOrderRefused for an item that is not on
 * the menu or not available now. The prices come from `menu`, never from the request.
 */
export function priceGuestOrder(
  menu: readonly MenuItem[],
  request: z.output<typeof GuestOrderRequestSchema>,
): Array<GuestOrderReceipt["lines"][number] & { itemId: string }> {
  const byId = new Map(menu.map((m) => [m.itemId, m]));
  return request.lines.map((l) => {
    const item = byId.get(l.itemId);
    if (!item) throw new GuestOrderRefused("an item is no longer on the menu");
    if (!item.available) throw new GuestOrderRefused(`${item.name} is not available right now`);
    return { itemId: item.itemId, name: item.name, quantity: l.quantity, unitPriceMinor: item.priceMinor, lineTotalMinor: lineTotalMinor(l.quantity, item.priceMinor) };
  });
}

/** Take a guest order: a draft sales order plus the guest's contact, together or not at all. */
export function placeGuestOrder(
  db: ErpDb,
  hubId: string,
  input: unknown,
  deps: { newId?: () => string; now?: Date; nextIndex?: (max: number) => number; newToken?: () => string } = {},
): GuestOrderReceipt {
  const parsed = GuestOrderRequestSchema.safeParse(input);
  if (!parsed.success) throw new GuestOrderRefused(parsed.error.issues[0]?.message ?? "the order is not valid");
  const req = parsed.data;
  const lines = priceGuestOrder(listMenu(db, hubId), req);
  const now = deps.now ?? new Date();
  const newId = deps.newId ?? randomUUID;
  const nextIndex = deps.nextIndex ?? ((max: number) => randomInt(max));

  return db.transaction(() => {
    let reference = guestReference(nextIndex);
    for (let tries = 0; db.select({ r: guestOrders.reference }).from(guestOrders).where(eq(guestOrders.reference, reference)).get(); tries++) {
      if (tries > 20) throw new Error("could not find a free order reference");
      reference = guestReference(nextIndex);
    }
    const order = createSalesOrder({
      id: newId(), hubId, customerRef: reference, currency: "ZAR", now,
      lines: lines.map((l) => ({ id: newId(), sku: `menu:${l.itemId}`, description: l.name, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor })),
    });
    saveSalesOrder(db, order);
    const statusToken = (deps.newToken ?? (() => randomBytes(24).toString("base64url")))();
    db.insert(guestOrders).values({
      reference, orderId: order.id, guestName: req.guestName, guestPhone: req.guestPhone, note: req.note ?? null, createdAt: now.toISOString(),
      statusTokenHash: hashToken(statusToken),
    }).run();
    return {
      reference, statusToken, currency: order.currency, totalMinor: order.totalMinor, createdAt: now.toISOString(),
      lines: lines.map(({ name, quantity, unitPriceMinor, lineTotalMinor: t }) => ({ name, quantity, unitPriceMinor, lineTotalMinor: t })),
    };
  });
}

/** The guest behind a sales order (for the Hub's own users), or null when it is not a guest order. */
export function guestContactFor(db: ErpDb, orderId: string): GuestContact | null {
  const g = db.select().from(guestOrders).where(eq(guestOrders.orderId, orderId)).get();
  if (!g) return null;
  const status = db.select({ s: salesOrders.status }).from(salesOrders).where(eq(salesOrders.id, orderId)).get()?.s ?? "draft";
  return { reference: g.reference, guestName: g.guestName, guestPhone: g.guestPhone, note: g.note, decision: guestDecision(status), declineReason: g.declineReason };
}

// ── Accept, decline, and the guest's status ──────────────────────────────────
// The restaurant decides once: accept confirms the draft sales order (menu lines are service
// lines for an Eatery), decline cancels it with an optional reason the guest can read. The guest
// learns the outcome only through the secret status token from the receipt; the Hub keeps its hash.

export type GuestDecision = "waiting" | "accepted" | "declined";
export type GuestContact = { reference: string; guestName: string; guestPhone: string; note: string | null; decision: GuestDecision; declineReason: string | null };
export type GuestOrderStatus = { reference: string; state: GuestDecision; reason: string | null; decidedAt: string | null };

/** Pure: how a sales order's status reads to its guest. */
export const guestDecision = (salesStatus: string): GuestDecision =>
  salesStatus === "draft" ? "waiting" : salesStatus === "cancelled" ? "declined" : "accepted";

export const hashToken = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

export const DeclineSchema = z.strictObject({ reason: z.string().trim().max(200).optional() });

export class GuestOrderNotFound extends Error {
  constructor(public readonly orderId: string) {
    super(`GuestOrderNotFound: ${orderId}`);
    this.name = "GuestOrderNotFound";
  }
}

export class GuestOrderAlreadyDecided extends Error {
  constructor(public readonly orderId: string, public readonly decision: GuestDecision) {
    super(`GuestOrderAlreadyDecided: ${orderId} is ${decision}`);
    this.name = "GuestOrderAlreadyDecided";
  }
}

function openGuestOrder(db: ErpDb, orderId: string): typeof guestOrders.$inferSelect {
  const g = z.uuid().safeParse(orderId).success ? db.select().from(guestOrders).where(eq(guestOrders.orderId, orderId)).get() : undefined;
  if (!g) throw new GuestOrderNotFound(orderId);
  const status = db.select({ s: salesOrders.status }).from(salesOrders).where(eq(salesOrders.id, orderId)).get()!.s;
  if (status !== "draft") throw new GuestOrderAlreadyDecided(orderId, guestDecision(status));
  return g;
}

/** Accept a waiting guest order: the draft sales order is confirmed. */
export function acceptGuestOrder(db: ErpDb, orderId: string, deps: { vertical: Vertical; now?: Date }): GuestContact {
  const now = deps.now ?? new Date();
  openGuestOrder(db, orderId);
  confirmOrder(db, orderId, { vertical: deps.vertical, now });
  db.update(guestOrders).set({ decidedAt: now.toISOString() }).where(eq(guestOrders.orderId, orderId)).run();
  return guestContactFor(db, orderId)!;
}

/** Decline a waiting guest order, with an optional reason the guest will see. */
export function declineGuestOrder(db: ErpDb, orderId: string, input: unknown, deps: { now?: Date } = {}): GuestContact {
  const { reason } = DeclineSchema.parse(input ?? {});
  const at = (deps.now ?? new Date()).toISOString();
  db.transaction((tx) => {
    openGuestOrder(db, orderId);
    const changed = tx.update(salesOrders).set({ status: "cancelled", updatedAt: at })
      .where(and(eq(salesOrders.id, orderId), eq(salesOrders.status, "draft"))).run().changes;
    if (changed !== 1) throw new GuestOrderAlreadyDecided(orderId, "accepted");
    tx.update(guestOrders).set({ decidedAt: at, declineReason: reason || null }).where(eq(guestOrders.orderId, orderId)).run();
  });
  return guestContactFor(db, orderId)!;
}

/** What a guest may know about their order, from the token in their link; null for any other token. */
export function guestOrderStatus(db: ErpDb, token: string): GuestOrderStatus | null {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  const g = db.select().from(guestOrders).where(eq(guestOrders.statusTokenHash, hashToken(token))).get();
  if (!g) return null;
  const status = db.select({ s: salesOrders.status }).from(salesOrders).where(eq(salesOrders.id, g.orderId)).get()!.s;
  const state = guestDecision(status);
  return { reference: g.reference, state, reason: state === "declined" ? g.declineReason : null, decidedAt: state === "waiting" ? null : g.decidedAt };
}

// ── Public catalogue (TASK-UI-032) ───────────────────────────────────────────
// Every Hub's listings are its menu items: an Eatery calls them a menu, other Hubs a catalogue.
// The catalogue is the same public projection, searchable by name and category. Read-only.

export const CatalogueQuerySchema = z.strictObject({
  q: z.string().trim().max(100).optional(),
  category: z.string().trim().min(1).max(50).optional(),
});
export type CatalogueQuery = z.input<typeof CatalogueQuerySchema>;

export type PublicCatalogue = { categories: string[]; total: number; items: PublicMenuItem[] };

const MAX_RESULTS = 100;

/**
 * Pure: the items matching `query`. `q` matches words in the name, description or category (each
 * word must appear, any case); `category` must match exactly. Categories are listed from all items,
 * so a guest can pick one before searching. At most 100 results; `total` counts every match.
 */
export function searchCatalogue(items: readonly PublicMenuItem[], query: z.output<typeof CatalogueQuerySchema>): PublicCatalogue {
  const words = (query.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const matches = items.filter((i) => {
    if (query.category && i.category !== query.category) return false;
    const text = `${i.name} ${i.description} ${i.category ?? ""}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  const categories = [...new Set(items.map((i) => i.category).filter((c): c is string => c !== null))].sort((a, b) => a.localeCompare(b));
  return { categories, total: matches.length, items: matches.slice(0, MAX_RESULTS) };
}

/** A Hub's public catalogue, searched. Throws ZodError for a query that does not check out. */
export function publicCatalogue(db: ErpDb, hubId: string, query: unknown = {}): PublicCatalogue {
  return searchCatalogue(publicMenu(db, hubId), CatalogueQuerySchema.parse(query));
}
