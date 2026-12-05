// Public API (consumer side, TASK-UI-031): a Hub's public menu and guest orders, same origin, no
// token, no cookies (hub-node publicServer.ts). Every answer is checked with a strict schema, so a
// page only ever gets the public fields, and anything extra is refused rather than shown.
import { z } from "zod";

export const PublicMenuItemSchema = z.strictObject({
  itemId: z.string().uuid(),
  name: z.string().max(100),
  description: z.string().max(500),
  category: z.string().max(50).nullable(),
  priceMinor: z.number().int().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  available: z.boolean(),
});
export type PublicMenuItem = z.infer<typeof PublicMenuItemSchema>;

export const PublicMenuSchema = z.strictObject({
  hub: z.strictObject({ name: z.string().max(100) }),
  items: z.array(PublicMenuItemSchema).max(500),
});
export type PublicMenu = z.infer<typeof PublicMenuSchema>;

export const GuestReceiptSchema = z.strictObject({
  reference: z.string().regex(/^EO-[2-9A-Z]{6}$/),
  /** Secret: the guest's only way to see whether the restaurant accepted. Kept in the page and the link. */
  statusToken: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  totalMinor: z.number().int().nonnegative(),
  lines: z.array(z.strictObject({ name: z.string().max(100), quantity: z.number().int().positive(), unitPriceMinor: z.number().int(), lineTotalMinor: z.number().int() })).max(30),
  createdAt: z.string(),
});
export type GuestReceipt = z.infer<typeof GuestReceiptSchema>;

export type GuestOrder = { guestName: string; guestPhone: string; note?: string; lines: { itemId: string; quantity: number }[] };

/** why: closed (no such Hub, or not taking guests), busy (too many requests), refused (with a reason), failed. */
export type PublicResult<T> = { ok: true; data: T } | { ok: false; why: "closed" | "busy" | "refused" | "failed"; reason?: string };

const HUB_ID = /^[0-9a-fA-F-]{36}$/;

async function readChecked<T>(res: Response, schema: z.ZodType<T>, pick: (body: unknown) => unknown): Promise<PublicResult<T>> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* not JSON */
  }
  if (res.ok) {
    const parsed = schema.safeParse(pick(body));
    return parsed.success ? { ok: true, data: parsed.data } : { ok: false, why: "failed" };
  }
  if (res.status === 404) return { ok: false, why: "closed" };
  if (res.status === 429) return { ok: false, why: "busy" };
  const reason = (body as { reason?: unknown } | null)?.reason;
  if (res.status === 422) return { ok: false, why: "refused", ...(typeof reason === "string" && reason.length <= 200 ? { reason } : {}) };
  return { ok: false, why: "failed" };
}

export async function getPublicMenu(hubId: string, doFetch: typeof fetch = fetch): Promise<PublicResult<PublicMenu>> {
  if (!HUB_ID.test(hubId)) return { ok: false, why: "closed" };
  try {
    const res = await doFetch(`/public/v1/hubs/${hubId}/menu`, { credentials: "omit" });
    return await readChecked(res, PublicMenuSchema, (b) => b);
  } catch {
    return { ok: false, why: "failed" };
  }
}

export async function submitGuestOrder(hubId: string, order: GuestOrder, doFetch: typeof fetch = fetch): Promise<PublicResult<GuestReceipt>> {
  if (!HUB_ID.test(hubId)) return { ok: false, why: "closed" };
  try {
    const res = await doFetch(`/public/v1/hubs/${hubId}/orders`, {
      method: "POST", credentials: "omit", headers: { "content-type": "application/json" }, body: JSON.stringify(order),
    });
    return await readChecked(res, GuestReceiptSchema, (b) => (b as { order?: unknown } | null)?.order);
  } catch {
    return { ok: false, why: "failed" };
  }
}

// ── Public catalogue (TASK-UI-032) ───────────────────────────────────────────

export const PublicCatalogueSchema = z.strictObject({
  hub: z.strictObject({ name: z.string().max(100) }),
  categories: z.array(z.string().max(50)).max(500),
  total: z.number().int().nonnegative(),
  items: z.array(PublicMenuItemSchema).max(100),
});
export type PublicCatalogue = z.infer<typeof PublicCatalogueSchema>;
export type CatalogueSearch = { q?: string; category?: string };

/** Pure: the search as the Hub reads it: trimmed, empty parts left out, too-long text cut. */
export function cleanSearch(search: CatalogueSearch): CatalogueSearch {
  const q = (search.q ?? "").trim().slice(0, 100);
  const category = (search.category ?? "").trim().slice(0, 50);
  return { ...(q ? { q } : {}), ...(category ? { category } : {}) };
}

export async function getPublicCatalogue(hubId: string, search: CatalogueSearch = {}, doFetch: typeof fetch = fetch): Promise<PublicResult<PublicCatalogue>> {
  if (!HUB_ID.test(hubId)) return { ok: false, why: "closed" };
  const query = new URLSearchParams(cleanSearch(search)).toString();
  try {
    const res = await doFetch(`/public/v1/hubs/${hubId}/catalogue${query ? `?${query}` : ""}`, { credentials: "omit" });
    return await readChecked(res, PublicCatalogueSchema, (b) => b);
  } catch {
    return { ok: false, why: "failed" };
  }
}

// ── Guest order status ───────────────────────────────────────────────────────

export const GuestOrderStatusSchema = z.strictObject({
  reference: z.string().regex(/^EO-[2-9A-Z]{6}$/),
  state: z.enum(["waiting", "accepted", "declined"]),
  reason: z.string().max(200).nullable(),
  decidedAt: z.string().nullable(),
});
export type GuestOrderStatus = z.infer<typeof GuestOrderStatusSchema>;

const TOKEN = /^[A-Za-z0-9_-]{20,64}$/;

/** Whether the restaurant accepted the order. `closed`: unknown token, or the restaurant is not open online. */
export async function getGuestOrderStatus(hubId: string, token: string, doFetch: typeof fetch = fetch): Promise<PublicResult<GuestOrderStatus>> {
  if (!HUB_ID.test(hubId) || !TOKEN.test(token)) return { ok: false, why: "closed" };
  try {
    const res = await doFetch(`/public/v1/hubs/${hubId}/orders/status/${token}`, { credentials: "omit", cache: "no-store" });
    return await readChecked(res, GuestOrderStatusSchema, (b) => (b as { status?: unknown } | null)?.status);
  } catch {
    return { ok: false, why: "failed" };
  }
}

/** The link a guest can keep: the token goes after #, so it is never sent to a server or a log. */
export const statusLink = (hubId: string, token: string): string => `/eatout/${hubId}/status#${token}`;
