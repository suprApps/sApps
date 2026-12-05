// TASK-UI-031: EatOut (guest side) and the owner's menu page, in a real browser against mocked APIs.
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

test.use({ serviceWorkers: "block" });

const HUB = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const TOKEN = "e2e-token-0123456789abcdefghijklmnopqrstuv";
const SOUP = "aaaaaaaa-1111-4111-8111-111111111111";
const PIE = "bbbbbbbb-2222-4222-8222-222222222222";
const CURRY = "cccccccc-3333-4333-8333-333333333333";
const items = [
  { itemId: SOUP, name: "Tomato soup", description: "With bread", category: "Starters", priceMinor: 6_500, currency: "ZAR", available: true },
  { itemId: PIE, name: "Chicken pie", description: "", category: "Mains", priceMinor: 9_000, currency: "ZAR", available: true },
  { itemId: CURRY, name: "Lamb curry", description: "", category: "Mains", priceMinor: 14_000, currency: "ZAR", available: false },
];

async function guestSide(page: Page, opts: { menuStatus?: number; orderStatus?: number; orderBody?: unknown } = {}) {
  const seen = { api: [] as string[], orders: [] as unknown[] };
  await page.route("**/api/**", (route) => {
    seen.api.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 404, json: { code: "NOT_FOUND" } });
  });
  await page.route(`**/public/v1/hubs/${HUB}/menu`, (route) =>
    route.fulfill(opts.menuStatus ? { status: opts.menuStatus, json: { code: "NOT_FOUND" } } : { status: 200, json: { hub: { name: "Cafe Rosa" }, items } }));
  await page.route(`**/public/v1/hubs/${HUB}/orders`, async (route) => {
    const body = route.request().postDataJSON();
    seen.orders.push(body);
    if (route.request().headers()["cookie"] || route.request().headers()["authorization"]) return route.fulfill({ status: 400, json: { code: "CREDENTIALS_SENT" } });
    if (opts.orderStatus) return route.fulfill({ status: opts.orderStatus, json: opts.orderBody ?? {} });
    return route.fulfill({ status: 201, json: { order: {
      reference: "EO-7K2Q9M", statusToken: "fake-status-token-for-tests", currency: "ZAR", totalMinor: 22_000, createdAt: "2026-12-05T12:00:00.000Z",
      lines: [{ name: "Tomato soup", quantity: 2, unitPriceMinor: 6_500, lineTotalMinor: 13_000 }, { name: "Chicken pie", quantity: 1, unitPriceMinor: 9_000, lineTotalMinor: 9_000 }],
    } } });
  });
  return seen;
}

test("a guest orders: picks items, gives name and phone, sees the reference; stays on the consumer side", async ({ page }) => {
  const seen = await guestSide(page);
  await page.goto(`/eatout/${HUB}`);
  await expect(page.getByRole("heading", { name: "Cafe Rosa" })).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0);
  await page.getByRole("button", { name: "One more Tomato soup" }).click();
  await page.getByRole("button", { name: "One more Tomato soup" }).click();
  await page.getByRole("button", { name: "One more Chicken pie" }).click();
  await expect(page.locator('[data-item="Lamb curry"]').getByTestId("not-available")).toBeVisible();
  await expect(page.getByRole("button", { name: "One more Lamb curry" })).toHaveCount(0);
  await expect(page.getByTestId("order-preview-total")).toHaveText("Total R 220.00");

  await page.getByLabel("Your name").fill("Ayanda");
  await page.getByLabel("Phone number").fill("082 555 0101");
  await page.getByLabel("Note for the restaurant (optional)").fill("Table 4");
  await page.getByRole("button", { name: "Place order" }).click();

  await expect(page.getByTestId("order-confirmation")).toBeVisible();
  await expect(page.getByTestId("order-reference")).toHaveText("EO-7K2Q9M");
  await expect(page.getByTestId("order-total")).toHaveText("Total R 220.00");
  expect(new URL(page.url()).pathname).toBe(`/eatout/${HUB}`);
  expect(seen.orders).toEqual([{ guestName: "Ayanda", guestPhone: "082 555 0101", note: "Table 4", lines: [{ itemId: SOUP, quantity: 2 }, { itemId: PIE, quantity: 1 }] }]);
  expect(seen.api).toEqual([]); // no owner API, no Hub token
});

test("before sending: it asks for items, a name and a phone number", async ({ page }) => {
  const seen = await guestSide(page);
  await page.goto(`/eatout/${HUB}`);
  await page.getByRole("button", { name: "Place order" }).click();
  await expect(page.getByTestId("order-problem")).toHaveText("Choose at least one item.");
  await page.getByRole("button", { name: "One more Chicken pie" }).click();
  await page.getByLabel("Your name").fill("Ayanda");
  await page.getByLabel("Phone number").fill("call me");
  await page.getByRole("button", { name: "Place order" }).click();
  await expect(page.getByTestId("order-problem")).toContainText("phone number");
  expect(seen.orders).toEqual([]);
});

test("a refused order shows the restaurant's reason; a closed restaurant says so", async ({ page }) => {
  await guestSide(page, { orderStatus: 422, orderBody: { code: "ORDER_REFUSED", reason: "Chicken pie is not available right now" } });
  await page.goto(`/eatout/${HUB}`);
  await page.getByRole("button", { name: "One more Chicken pie" }).click();
  await page.getByLabel("Your name").fill("Ayanda");
  await page.getByLabel("Phone number").fill("0825550101");
  await page.getByRole("button", { name: "Place order" }).click();
  await expect(page.getByTestId("order-problem")).toContainText("Chicken pie is not available right now");
  await expect(page.getByTestId("order-confirmation")).toHaveCount(0);

  await page.unrouteAll();
  await guestSide(page, { menuStatus: 404 });
  await page.goto(`/eatout/${HUB}`);
  await expect(page.getByTestId("menu-unavailable")).toContainText("not taking orders online");
});

test("accessibility: the EatOut page has no critical or serious axe violations", async ({ page }) => {
  test.setTimeout(90_000);
  await guestSide(page);
  await page.goto(`/eatout/${HUB}`);
  await expect(page.getByRole("heading", { name: "Cafe Rosa" })).toBeVisible();
  const bad = (await new AxeBuilder({ page }).analyze()).violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(bad.map((v) => v.id)).toEqual([]);
});

test("owner: the guest menu page adds an item and takes one off the menu", async ({ page }) => {
  const menu = items.map((i, n) => ({ ...i, position: n, updatedAt: "2026-12-01T00:00:00.000Z" }));
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (route.request().headers()["authorization"] !== `Bearer ${TOKEN}`) return json({ code: "UNAUTHORIZED" }, 401);
    if (url.pathname === "/api/hub") return json({ name: "Cafe Rosa", vertical: "Eatery", status: "active", networkMode: "online" });
    if (url.pathname === "/api/menu" && method === "GET") return json({ items: menu });
    if (url.pathname === "/api/menu" && method === "POST") {
      const body = route.request().postDataJSON();
      writes.push({ method, path: url.pathname, body });
      const item = { itemId: "dddddddd-4444-4444-8444-444444444444", description: "", category: null, currency: "ZAR", available: true, position: 9, updatedAt: "x", ...body };
      menu.push(item);
      return json({ item });
    }
    const one = /^\/api\/menu\/(.+)$/.exec(url.pathname);
    if (one && method === "PATCH") {
      const body = route.request().postDataJSON();
      writes.push({ method, path: url.pathname, body });
      const item = menu.find((m) => m.itemId === one[1])!;
      Object.assign(item, body);
      return json({ item });
    }
    return json({ code: "NOT_FOUND" }, 404);
  });
  await page.goto(`/hub#token=${TOKEN}`);
  await page.getByRole("link", { name: "Guest menu" }).click();
  await expect(page.getByTestId("menu-row")).toHaveCount(3);

  await page.getByLabel("Name").fill("Malva pudding");
  await page.getByLabel("Price in rand").fill("45.50");
  await page.getByRole("button", { name: "Add item" }).click();
  await expect(page.getByTestId("menu-message")).toHaveText("Added Malva pudding.");
  await expect(page.locator('[data-item="Malva pudding"]')).toBeVisible();

  await page.getByRole("button", { name: "Tomato soup: on the menu" }).click();
  await expect(page.getByTestId("menu-message")).toHaveText("Tomato soup is off the menu.");
  await expect(page.getByRole("button", { name: "Tomato soup: off for now" })).toHaveAttribute("aria-pressed", "false");
  expect(writes).toEqual([
    { method: "POST", path: "/api/menu", body: { name: "Malva pudding", priceMinor: 4_550, description: "", category: null } },
    { method: "PATCH", path: `/api/menu/${SOUP}`, body: { available: false } },
  ]);
});

test("after ordering, the guest sees 'waiting', then 'accepted' without reloading; the saved link works", async ({ page }) => {
  await guestSide(page);
  let state = "waiting";
  const tokens: string[] = [];
  await page.route(`**/public/v1/hubs/${HUB}/orders/status/**`, (route) => {
    tokens.push(new URL(route.request().url()).pathname.split("/").pop()!);
    return route.fulfill({ status: 200, json: { status: { reference: "EO-7K2Q9M", state, reason: null, decidedAt: state === "waiting" ? null : "2026-12-05T12:05:00.000Z" } } });
  });
  await page.clock.install();
  await page.goto(`/eatout/${HUB}`);
  await page.getByRole("button", { name: "One more Chicken pie" }).click();
  await page.getByLabel("Your name").fill("Ayanda");
  await page.getByLabel("Phone number").fill("0825550101");
  await page.getByRole("button", { name: "Place order" }).click();

  const status = page.getByTestId("order-status");
  await expect(status).toHaveAttribute("data-state", "waiting");
  await expect(status).toContainText("Waiting for the restaurant");
  state = "accepted";
  await page.clock.runFor(16_000);
  await expect(status).toHaveAttribute("data-state", "accepted");
  await expect(status).toContainText("Accepted.");
  expect(new Set(tokens)).toEqual(new Set(["fake-status-token-for-tests"]));

  const link = await page.getByTestId("status-link").getAttribute("href");
  expect(link).toBe(`/eatout/${HUB}/status#fake-status-token-for-tests`);
  state = "declined";
  await page.unroute(`**/public/v1/hubs/${HUB}/orders/status/**`);
  await page.route(`**/public/v1/hubs/${HUB}/orders/status/**`, (route) =>
    route.fulfill({ status: 200, json: { status: { reference: "EO-7K2Q9M", state: "declined", reason: "Kitchen closed early", decidedAt: "x" } } }));
  await page.goto(link!);
  await expect(page.getByTestId("order-status")).toContainText("Declined. The restaurant said: Kitchen closed early");
});

test("owner: a waiting guest order can be accepted from the sales order page", async ({ page }) => {
  const ORDER = "dddddddd-4444-4444-8444-444444444444";
  let decision = "waiting";
  const posts: string[] = [];
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (route.request().headers()["authorization"] !== `Bearer ${TOKEN}`) return json({ code: "UNAUTHORIZED" }, 401);
    const guest = () => ({ reference: "EO-7K2Q9M", guestName: "Ayanda", guestPhone: "0825550101", note: null, decision, declineReason: null });
    if (url.pathname === "/api/hub") return json({ name: "Cafe Rosa", vertical: "Eatery", status: "active", networkMode: "online" });
    if (url.pathname === `/api/o2c/orders/${ORDER}`) {
      return json({ order: {
        orderId: ORDER, customerRef: "EO-7K2Q9M", customerDid: null, variant: "Standard", status: decision === "accepted" ? "confirmed" : "draft", currency: "ZAR", totalMinor: 9_000, lineCount: 1,
        lease: null, createdAt: "2026-12-05T12:00:00.000Z", updatedAt: "2026-12-05T12:00:00.000Z",
        lines: [{ lineId: SOUP, sku: `menu:${PIE}`, description: "Chicken pie", quantity: 1, unitPriceMinor: 9_000, lineTotalMinor: 9_000, dispatched: 0 }],
        dispatches: [], invoices: [], guest: guest(),
      } });
    }
    if (url.pathname === `/api/guest-orders/${ORDER}/accept` && route.request().method() === "POST") {
      posts.push("accept");
      decision = "accepted";
      return json({ guest: guest() });
    }
    return json({ code: "NOT_FOUND" }, 404);
  });
  await page.goto(`/hub/o2c/${ORDER}#token=${TOKEN}`);
  await expect(page.getByTestId("guest-decision")).toHaveAttribute("data-decision", "waiting");
  await page.getByRole("button", { name: "Accept order" }).click();
  await expect(page.getByTestId("decision-message")).toContainText("Accepted.");
  await expect(page.getByTestId("guest-decision")).toHaveAttribute("data-decision", "accepted");
  await expect(page.getByTestId("guest-decide")).toHaveCount(0);
  expect(posts).toEqual(["accept"]);
});
