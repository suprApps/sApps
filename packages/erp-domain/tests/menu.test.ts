// TASK-UI-031 (domain side): the menu, its public projection, and guest orders as draft sales orders.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { guestOrders, salesOrders } from "../src/db/schema.js";
import {
  addMenuItem, guestReference, GuestOrderRefused, listMenu, MenuItemNotFound, placeGuestOrder, publicCatalogue, publicMenu, searchCatalogue, updateMenuItem,
} from "../src/menu/index.js";
import { menuEnabled } from "../src/verticals/index.js";
import { getSalesOrderView, listSalesOrders } from "../src/order-to-cash/views.js";
import { confirmOrder } from "../src/order-to-cash/service.js";

const HUB = "cafe";
function setup() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  const soup = addMenuItem(db, HUB, { name: "Tomato soup", description: "With bread", category: "Starters", priceMinor: 6_500, position: 1 });
  const pie = addMenuItem(db, HUB, { name: "Chicken pie", priceMinor: 9_000, position: 2 });
  const gone = addMenuItem(db, HUB, { name: "Lamb curry", priceMinor: 14_000, available: false, position: 3 });
  return { db, soup, pie, gone };
}
const guest = (lines: Array<{ itemId: string; quantity: number }>, over = {}) => ({ guestName: "Ayanda", guestPhone: "+27 82 555 0101", lines, ...over });

describe("menu (owner side)", () => {
  it("adds and edits items, ordered by position; another Hub's items are not touched", () => {
    const { db, soup, pie } = setup();
    expect(listMenu(db, HUB).map((m) => m.name)).toEqual(["Tomato soup", "Chicken pie", "Lamb curry"]);
    expect(soup).toMatchObject({ description: "With bread", category: "Starters", currency: "ZAR", available: true });
    expect(updateMenuItem(db, HUB, pie.itemId, { priceMinor: 9_500, available: false })).toMatchObject({ priceMinor: 9_500, available: false });
    // An edit changes only what it names: soup keeps its description, category and position.
    expect(updateMenuItem(db, HUB, soup.itemId, { priceMinor: 7_000 })).toMatchObject({ priceMinor: 7_000, description: "With bread", category: "Starters", position: 1, available: true });
    expect(() => updateMenuItem(db, "other-hub", pie.itemId, { priceMinor: 1 })).toThrow(MenuItemNotFound);
    expect(() => updateMenuItem(db, HUB, randomUUID(), { priceMinor: 1 })).toThrow(MenuItemNotFound);
    expect(() => updateMenuItem(db, HUB, "nope", { priceMinor: 1 })).toThrow(MenuItemNotFound);
    expect(listMenu(db, "other-hub")).toEqual([]);
  });

  it("refuses bad input: empty name, negative or huge price, unknown fields, an empty patch", () => {
    const { db, pie } = setup();
    for (const bad of [{ name: " ", priceMinor: 1 }, { name: "A", priceMinor: -1 }, { name: "A", priceMinor: 10_000_001 }, { name: "A", priceMinor: 1, costMinor: 5 }, { name: "A", priceMinor: 1.5 }]) {
      expect(() => addMenuItem(db, HUB, bad)).toThrow();
    }
    expect(() => updateMenuItem(db, HUB, pie.itemId, {})).toThrow(/at least one field/);
  });

  it("the menu is for Eatery Hubs only", () => {
    expect(menuEnabled("Eatery")).toBe(true);
    for (const v of ["Reseller", "Manufacturer", "Farm", "Workshop", "RealEstate"] as const) expect(menuEnabled(v)).toBe(false);
  });
});

describe("public menu", () => {
  it("shows only the public fields, unavailable items marked", () => {
    const { db } = setup();
    const menu = publicMenu(db, HUB);
    expect(menu).toHaveLength(3);
    for (const m of menu) expect(Object.keys(m).sort()).toEqual(["available", "category", "currency", "description", "itemId", "name", "priceMinor"]);
    expect(menu.find((m) => m.name === "Lamb curry")!.available).toBe(false);
    expect(JSON.stringify(menu)).not.toMatch(/hubId|cafe|position|updatedAt|cost|margin|lot|supplier/i);
  });
});

describe("guest orders", () => {
  it("priced from the menu, stored as a draft sales order with the reference as customer; contact kept apart", () => {
    const { db, soup, pie } = setup();
    const at = new Date("2026-12-05T12:00:00.000Z");
    const picks = [0, 1, 2, 3, 4, 5];
    const receipt = placeGuestOrder(db, HUB, guest([{ itemId: soup.itemId, quantity: 2 }, { itemId: pie.itemId, quantity: 1 }], { note: "No onions" }), { now: at, nextIndex: () => picks.shift() ?? 0 });
    expect(receipt).toEqual({
      reference: "EO-234567", currency: "ZAR", totalMinor: 22_000, createdAt: at.toISOString(),
      lines: [{ name: "Tomato soup", quantity: 2, unitPriceMinor: 6_500, lineTotalMinor: 13_000 }, { name: "Chicken pie", quantity: 1, unitPriceMinor: 9_000, lineTotalMinor: 9_000 }],
    });
    const [order] = listSalesOrders(db);
    expect(order).toMatchObject({ customerRef: "EO-234567", status: "draft", variant: "Standard", totalMinor: 22_000 });
    const view = getSalesOrderView(db, order!.orderId)!;
    expect(view.guest).toEqual({ reference: "EO-234567", guestName: "Ayanda", guestPhone: "+27 82 555 0101", note: "No onions" });
    expect(view.lines.map((l) => [l.sku, l.description])).toEqual([[`menu:${soup.itemId}`, "Tomato soup"], [`menu:${pie.itemId}`, "Chicken pie"]]);
    // Eatery: menu lines are service lines, so the owner can confirm without stock.
    expect(confirmOrder(db, order!.orderId, { vertical: "Eatery" }).serviceLines).toHaveLength(2);
  });

  it("refuses unavailable or unknown items, bad contacts, too many or repeated lines; stores nothing", () => {
    const { db, soup, gone } = setup();
    expect(() => placeGuestOrder(db, HUB, guest([{ itemId: gone.itemId, quantity: 1 }]))).toThrow(/Lamb curry is not available/);
    expect(() => placeGuestOrder(db, HUB, guest([{ itemId: randomUUID(), quantity: 1 }]))).toThrow(GuestOrderRefused);
    expect(() => placeGuestOrder(db, "other-hub", guest([{ itemId: soup.itemId, quantity: 1 }]))).toThrow(/no longer on the menu/);
    for (const bad of [
      guest([{ itemId: soup.itemId, quantity: 0 }]), guest([{ itemId: soup.itemId, quantity: 21 }]), guest([]),
      guest([{ itemId: soup.itemId, quantity: 1 }, { itemId: soup.itemId, quantity: 1 }]),
      guest([{ itemId: soup.itemId, quantity: 1 }], { guestPhone: "call me" }), guest([{ itemId: soup.itemId, quantity: 1 }], { guestName: "" }),
      { ...guest([{ itemId: soup.itemId, quantity: 1 }]), priceMinor: 1 },
    ]) expect(() => placeGuestOrder(db, HUB, bad)).toThrow(GuestOrderRefused);
    expect(db.select().from(salesOrders).all()).toEqual([]);
    expect(db.select().from(guestOrders).all()).toEqual([]);
  });

  it("references are readable and unique; a collision picks another", () => {
    expect(guestReference(() => 0)).toBe("EO-222222");
    expect(guestReference((max) => max - 1)).toBe("EO-ZZZZZZ");
    const { db, soup } = setup();
    const first = placeGuestOrder(db, HUB, guest([{ itemId: soup.itemId, quantity: 1 }]), { nextIndex: () => 0 });
    let calls = 0;
    const second = placeGuestOrder(db, HUB, guest([{ itemId: soup.itemId, quantity: 1 }]), { nextIndex: () => (calls++ < 6 ? 0 : 1) });
    expect(first.reference).toBe("EO-222222");
    expect(second.reference).not.toBe(first.reference);
  });
});

describe("public catalogue", () => {
  it("searches name, description and category, every word, any case; category is exact", () => {
    const { db } = setup();
    addMenuItem(db, HUB, { name: "Bread roll", description: "Fresh tomato bread", category: "Sides", priceMinor: 1_500, position: 4 });
    expect(publicCatalogue(db, HUB).items.map((i) => i.name)).toEqual(["Tomato soup", "Chicken pie", "Lamb curry", "Bread roll"]);
    expect(publicCatalogue(db, HUB, { q: "TOMATO" }).items.map((i) => i.name)).toEqual(["Tomato soup", "Bread roll"]);
    expect(publicCatalogue(db, HUB, { q: "tomato bread" }).items.map((i) => i.name)).toEqual(["Tomato soup", "Bread roll"]);
    expect(publicCatalogue(db, HUB, { q: "tomato", category: "Sides" }).items.map((i) => i.name)).toEqual(["Bread roll"]);
    expect(publicCatalogue(db, HUB, { q: "starters" }).items.map((i) => i.name)).toEqual(["Tomato soup"]);
    expect(publicCatalogue(db, HUB, { q: "nothing like this" })).toMatchObject({ total: 0, items: [] });
    expect(publicCatalogue(db, HUB).categories).toEqual(["Sides", "Starters"]);
  });

  it("public fields only; unavailable items listed and marked; at most 100 shown, all counted", () => {
    const { db } = setup();
    const all = publicCatalogue(db, HUB);
    for (const i of all.items) expect(Object.keys(i).sort()).toEqual(["available", "category", "currency", "description", "itemId", "name", "priceMinor"]);
    expect(all.items.find((i) => i.name === "Lamb curry")!.available).toBe(false);
    const many = searchCatalogue(Array.from({ length: 150 }, (_, n) => ({ itemId: randomUUID(), name: `Bolt ${n}`, description: "", category: null, priceMinor: 100, currency: "ZAR", available: true })), {});
    expect([many.total, many.items.length]).toEqual([150, 100]);
  });

  it("refuses a bad query", () => {
    const { db } = setup();
    for (const bad of [{ q: "x".repeat(101) }, { category: "" }, { sort: "price" }]) expect(() => publicCatalogue(db, HUB, bad)).toThrow();
  });
});
