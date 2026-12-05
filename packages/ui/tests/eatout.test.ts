// TASK-UI-031: EatOut helpers, the public API, privacy of the rendered pages, and the owner's menu helpers.
import { describe, expect, it, vi } from "vitest";
import { render } from "svelte/server";
import { byCategory, cartSummary, changeQuantity, MAX_PER_ITEM, price, validPhone } from "../src/lib/consumer/cart.js";
import { getGuestOrderStatus, getPublicMenu, statusLink, submitGuestOrder, type PublicMenuItem } from "../src/lib/consumer/publicApi.js";
import EatOutPage from "../src/routes/(consumer)/eatout/[hubId]/+page.svelte";
import OrderConfirmation from "../src/lib/consumer/OrderConfirmation.svelte";
import { minorToInput, randToMinor } from "../src/lib/menuForm.js";
import { navItemsFor } from "../src/lib/nav.js";

const HUB = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const item = (n: number, over: Partial<PublicMenuItem> = {}): PublicMenuItem => ({
  itemId: `0000000${n}-0000-4000-8000-000000000000`, name: `Item ${n}`, description: "", category: null, priceMinor: 1_000 * n, currency: "ZAR", available: true, ...over,
});
const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const PRIVATE = ["costOfGoods", "supplierMargin", "unitCost", "lotId", "agentConfig", "costMinor", "guestPhone", "hubId"];

describe("cart", () => {
  it("quantities stay between 0 and the limit; unavailable items cannot be added", () => {
    const a = item(1);
    let cart = changeQuantity({}, a, 1);
    cart = changeQuantity(cart, a, 1);
    expect(cart).toEqual({ [a.itemId]: 2 });
    expect(changeQuantity(cart, a, -5)).toEqual({});
    expect(changeQuantity({}, a, 99)[a.itemId]).toBe(MAX_PER_ITEM);
    expect(changeQuantity({}, item(2, { available: false }), 1)).toEqual({});
  });

  it("summary in menu order with a preview total; groups by category, uncategorised last", () => {
    const menu = [item(1, { category: "Mains" }), item(2), item(3, { category: "Starters" })];
    const s = cartSummary({ [menu[2]!.itemId]: 1, [menu[0]!.itemId]: 2 }, menu);
    expect(s.lines.map((l) => [l.item.name, l.quantity, l.totalMinor])).toEqual([["Item 1", 2, 2_000], ["Item 3", 1, 3_000]]);
    expect([s.totalMinor, s.count]).toEqual([5_000, 3]);
    expect(byCategory(menu).map((g) => [g.category, g.items.length])).toEqual([["Mains", 1], ["Starters", 1], ["More", 1]]);
  });

  it("prices and phone numbers", () => {
    expect(price(123_450, "ZAR")).toBe("R 1 234.50");
    expect(price(1_200, "USD")).toBe("USD 12.00");
    expect(validPhone("+27 82 555 0101")).toBe(true);
    expect(validPhone("082-555-0101")).toBe(true);
    for (const bad of ["12345", "call me", "+27 82 555 0101 000000"]) expect(validPhone(bad)).toBe(false);
  });
});

describe("public API", () => {
  it("a menu is read with no credentials; an extra (private) field is refused, not shown", async () => {
    const ok = answer(200, { hub: { name: "Cafe" }, items: [item(1)] });
    expect(await getPublicMenu(HUB, ok)).toEqual({ ok: true, data: { hub: { name: "Cafe" }, items: [item(1)] } });
    const [path, init] = (ok as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]!;
    expect([path, init.credentials]).toEqual([`/public/v1/hubs/${HUB}/menu`, "omit"]);
    expect(await getPublicMenu(HUB, answer(200, { hub: { name: "Cafe" }, items: [{ ...item(1), costMinor: 400 }] }))).toEqual({ ok: false, why: "failed" });
    expect(await getPublicMenu("../../api/hub", ok)).toEqual({ ok: false, why: "closed" });
  });

  it("maps closed, busy, refused (with the reason) and failed", async () => {
    const order = { guestName: "A", guestPhone: "0825550101", lines: [{ itemId: item(1).itemId, quantity: 1 }] };
    expect(await submitGuestOrder(HUB, order, answer(404, { code: "NOT_FOUND" }))).toEqual({ ok: false, why: "closed" });
    expect(await submitGuestOrder(HUB, order, answer(429, { code: "TOO_MANY_REQUESTS" }))).toEqual({ ok: false, why: "busy" });
    expect(await submitGuestOrder(HUB, order, answer(422, { code: "ORDER_REFUSED", reason: "Soup is not available right now" }))).toEqual({ ok: false, why: "refused", reason: "Soup is not available right now" });
    expect(await submitGuestOrder(HUB, order, answer(500, {}))).toEqual({ ok: false, why: "failed" });
    const receipt = { reference: "EO-7K2Q9M", statusToken: "fake-status-token-for-tests", currency: "ZAR", totalMinor: 1_000, createdAt: "x", lines: [{ name: "Item 1", quantity: 1, unitPriceMinor: 1_000, lineTotalMinor: 1_000 }] };
    expect(await submitGuestOrder(HUB, order, answer(201, { order: receipt }))).toEqual({ ok: true, data: receipt });
    expect(await submitGuestOrder(HUB, order, answer(201, { order: { ...receipt, guestPhone: "0825550101" } }))).toEqual({ ok: false, why: "failed" });
  });
});

describe("privacy of the rendered pages", () => {
  it("the EatOut page and the confirmation contain no private field", () => {
    const menu = { ok: true as const, data: { hub: { name: "Cafe Rosa" }, items: [item(1, { name: "Tomato soup", category: "Starters" }), item(2, { name: "Lamb curry", available: false })] } };
    const page = render(EatOutPage, { props: { data: { hubId: HUB, menu } } }).body;
    expect(page).toContain("Tomato soup");
    expect(page).toContain("Not available right now");
    for (const word of PRIVATE) expect(page).not.toContain(word);
    expect(page).not.toMatch(/href="\/hub/);
    const confirm = render(OrderConfirmation, { props: { hubName: "Cafe Rosa", hubId: HUB, receipt: { reference: "EO-7K2Q9M", statusToken: "fake-status-token-for-tests", currency: "ZAR", totalMinor: 2_000, createdAt: "x", lines: [{ name: "Tomato soup", quantity: 2, unitPriceMinor: 1_000, lineTotalMinor: 2_000 }] } } }).body;
    expect(confirm).toContain("EO-7K2Q9M");
    expect(confirm).toContain("R 20.00");
    for (const word of PRIVATE) expect(confirm).not.toContain(word);
  });

  it("a closed restaurant says so in words", () => {
    const html = render(EatOutPage, { props: { data: { hubId: HUB, menu: { ok: false as const, why: "closed" as const } } } }).body;
    expect(html).toContain("not taking orders online right now");
  });
});

describe("owner side", () => {
  it("rand input to minor units and back", () => {
    expect(randToMinor("65")).toBe(6_500);
    expect(randToMinor("65.5")).toBe(6_550);
    expect(randToMinor("R 1 234,50")).toBe(123_450);
    for (const bad of ["", "-5", "abc", "1.234", "100000.01"]) expect(randToMinor(bad)).toBeNull();
    expect(minorToInput(6_550)).toBe("65.50");
  });

  it("the nav names the listings by kind of Hub: Guest menu for an Eatery, Catalogue for the rest", () => {
    expect(navItemsFor("Eatery").map((i) => i.label)).toContain("Guest menu");
    expect(navItemsFor("Eatery").map((i) => i.label)).not.toContain("Catalogue");
    for (const v of ["Reseller", "Manufacturer", "Farm", "Workshop", "RealEstate"] as const) {
      const labels = navItemsFor(v).map((i) => i.label);
      expect(labels).toContain("Catalogue");
      expect(labels).not.toContain("Guest menu");
    }
  });
});

describe("guest order status", () => {
  const TOKEN = "fake-status-token-for-tests";
  it("asks with no credentials and checks the answer strictly", async () => {
    const ok = answer(200, { status: { reference: "EO-7K2Q9M", state: "accepted", reason: null, decidedAt: "x" } });
    expect(await getGuestOrderStatus(HUB, TOKEN, ok)).toEqual({ ok: true, data: { reference: "EO-7K2Q9M", state: "accepted", reason: null, decidedAt: "x" } });
    const [path, init] = (ok as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]!;
    expect([path, init.credentials]).toEqual([`/public/v1/hubs/${HUB}/orders/status/${TOKEN}`, "omit"]);
    expect(await getGuestOrderStatus(HUB, TOKEN, answer(200, { status: { reference: "EO-7K2Q9M", state: "accepted", reason: null, decidedAt: "x", guestPhone: "0825550101" } }))).toEqual({ ok: false, why: "failed" });
    expect(await getGuestOrderStatus(HUB, TOKEN, answer(404, { code: "NOT_FOUND" }))).toEqual({ ok: false, why: "closed" });
    expect(await getGuestOrderStatus(HUB, "../../api/hub", ok)).toEqual({ ok: false, why: "closed" });
  });

  it("the status link keeps the token after #, so it is never sent to a server", () => {
    expect(statusLink(HUB, TOKEN)).toBe(`/eatout/${HUB}/status#${TOKEN}`);
  });
});
