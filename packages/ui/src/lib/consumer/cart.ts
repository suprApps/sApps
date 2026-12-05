// The guest's choices on the EatOut page (TASK-UI-031). Pure, unit-tested. The total shown here is a
// preview: the Hub prices the order again from its own menu.
import type { PublicMenuItem } from "./publicApi.js";

export const MAX_PER_ITEM = 20;
export const MAX_LINES = 30;

export type Cart = Readonly<Record<string, number>>;

/** Change one item's quantity by `delta`, kept between 0 and MAX_PER_ITEM; unavailable items stay at 0. */
export function changeQuantity(cart: Cart, item: Pick<PublicMenuItem, "itemId" | "available">, delta: number): Cart {
  const next = Math.min(MAX_PER_ITEM, Math.max(0, (cart[item.itemId] ?? 0) + delta));
  if (!item.available && next > 0) return cart;
  const out: Record<string, number> = { ...cart };
  if (next === 0) delete out[item.itemId];
  else if (out[item.itemId] !== undefined || Object.keys(out).length < MAX_LINES) out[item.itemId] = next;
  return out;
}

/** The order lines, in menu order, and the preview total in minor units. */
export function cartSummary(cart: Cart, menu: readonly PublicMenuItem[]) {
  const lines = menu.filter((m) => (cart[m.itemId] ?? 0) > 0).map((m) => ({ item: m, quantity: cart[m.itemId]!, totalMinor: Math.round(cart[m.itemId]! * m.priceMinor) }));
  return { lines, totalMinor: lines.reduce((s, l) => s + l.totalMinor, 0), count: lines.reduce((s, l) => s + l.quantity, 0) };
}

/** Items grouped by category, in menu order; items with no category last, under "More". */
export function byCategory(menu: readonly PublicMenuItem[]): { category: string; items: PublicMenuItem[] }[] {
  const groups = new Map<string, PublicMenuItem[]>();
  for (const m of menu) {
    const key = m.category ?? "";
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  const named = [...groups].filter(([k]) => k !== "").map(([category, items]) => ({ category, items }));
  const rest = groups.get("");
  return rest ? [...named, { category: "More", items: rest }] : named;
}

/** "R 65.00" for rand; "USD 12.00" otherwise. Spaces between thousands, like the Hub side. */
export function price(minor: number, currency: string): string {
  const [whole, cents] = (Math.abs(minor) / 100).toFixed(2).split(".");
  const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return `${minor < 0 ? "-" : ""}${currency === "ZAR" ? "R" : currency} ${grouped}.${cents}`;
}

/** A phone number the Hub will take: 6 to 20 digits, spaces, brackets, dashes, an optional leading +. */
export const validPhone = (phone: string): boolean => /^\+?[0-9 ()-]{6,20}$/.test(phone.trim());
