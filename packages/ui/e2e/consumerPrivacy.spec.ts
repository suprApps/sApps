// TASK-UI-052: consumer privacy regression suite. Every consumer page, in every state a guest can
// reach, is rendered in a real browser. The full HTML must hold none of the private field names,
// and the consumer shell's HTML must match its stored snapshot, so any new text on a consumer page
// is a reviewed change. A second Hub answers with private fields planted in every object: the
// page must show neither the field names nor their values.
//
// Update the snapshots after a reviewed change with:
//   pnpm -F @sapps/ui exec playwright test e2e/consumerPrivacy.spec.ts --update-snapshots
import { test, expect, type Page } from "@playwright/test";
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

test.use({ serviceWorkers: "block", timezoneId: "UTC", locale: "en-ZA" });

/** The field names a consumer page must never show (TASK-UI-052). */
const FORBIDDEN = ["costOfGoods", "supplierMargin", "unitCost", "seatRoster", "billingHistory", "agentConfig", "keyRef", "lotId"];

const HUB = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const STATUS_TOKEN = "fake-status-token-for-tests";
const SOUP = "aaaaaaaa-1111-4111-8111-111111111111";
const PIE = "bbbbbbbb-2222-4222-8222-222222222222";
const CURRY = "cccccccc-3333-4333-8333-333333333333";
const T = "2026-12-05T12:00:00.000Z";
const items = [
  { itemId: SOUP, name: "Tomato soup", description: "With bread", category: "Starters", priceMinor: 6_500, currency: "ZAR", available: true },
  { itemId: PIE, name: "Chicken pie", description: "", category: "Mains", priceMinor: 9_000, currency: "ZAR", available: true },
  { itemId: CURRY, name: "Lamb curry", description: "", category: "Mains", priceMinor: 14_000, currency: "ZAR", available: false },
];
const placed = {
  reference: "EO-7K2Q9M", statusToken: STATUS_TOKEN, currency: "ZAR", totalMinor: 9_000, createdAt: T,
  lines: [{ name: "Chicken pie", quantity: 1, unitPriceMinor: 9_000, lineTotalMinor: 9_000 }],
};
const status = (state: string, reason: string | null = null) => ({ status: { reference: "EO-7K2Q9M", state, reason, decidedAt: state === "waiting" ? null : T } });

/** What a buggy or hostile Hub might add: every private field, with a value that must not show. */
const PLANTED: Record<string, unknown> = {
  costOfGoods: 4_242, supplierMargin: "MARGIN-PLANTED-7731", unitCost: 3_131, seatRoster: [{ name: "ROSTER-PLANTED-Thandi" }],
  billingHistory: [{ amountZAR: 100, note: "BILLING-PLANTED-0001" }], agentConfig: { endpoint: "https://agent.invalid/PLANTED", keyRef: "fake-key-ref-for-tests" },
  keyRef: "fake-key-ref-for-tests", lotId: "LOT-PLANTED-5150",
};
const PLANTED_VALUES = ["4242", "MARGIN-PLANTED", "3131", "ROSTER-PLANTED", "BILLING-PLANTED", "agent.invalid", "fake-key-ref-for-tests", "LOT-PLANTED"];
const leak = <T extends object>(o: T) => ({ ...o, ...PLANTED });

type Mode = "honest" | "leaky";

/** One Hub's public API. The owner API always answers 401: consumer pages must never call it. */
async function publicHub(page: Page, mode: Mode, state = { status: "waiting", reason: null as string | null }) {
  const seen = { ownerApi: [] as string[] };
  const shape = (o: object) => (mode === "leaky" ? leak(o) : o);
  const hub = shape({ name: "Cafe Rosa" });
  const list = mode === "leaky" ? items.map(leak) : items;
  await page.route(/\/(api|public)\//, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/")) {
      seen.ownerApi.push(url.pathname);
      return route.fulfill({ status: 401, json: { code: "UNAUTHORIZED" } });
    }
    const path = url.pathname;
    if (path === `/public/v1/hubs/${HUB}/menu`) return route.fulfill({ json: shape({ hub, items: list }) });
    if (path === `/public/v1/hubs/${HUB}/catalogue`) return route.fulfill({ json: shape({ hub, categories: ["Mains", "Starters"], total: list.length, items: list }) });
    if (path === `/public/v1/hubs/${HUB}/orders` && route.request().method() === "POST") {
      const order = mode === "leaky" ? { ...leak(placed), lines: placed.lines.map(leak) } : placed;
      return route.fulfill({ status: 201, json: shape({ order }) });
    }
    if (path === `/public/v1/hubs/${HUB}/reservations/status/${STATUS_TOKEN}`) {
      const body = { status: { reference: "RS-7K2Q9M", state: "waiting", reason: null, decidedAt: null, date: "2026-12-12", time: "19:00", partySize: 4 } };
      return route.fulfill({ json: mode === "leaky" ? leak({ status: leak(body.status) }) : body });
    }
    if (path === `/public/v1/hubs/${HUB}/reservations/availability`) {
      const body = { availability: { date: "2026-12-12", open: true, partySize: 2, maxParty: 6, slots: [{ time: "19:00", seatsLeft: 4, fits: true }] } };
      return route.fulfill({ json: mode === "leaky" ? leak({ availability: leak(body.availability) }) : body });
    }
    if (path === `/public/v1/hubs/${HUB}/orders/status/${STATUS_TOKEN}`) {
      const body = status(state.status, state.reason);
      return route.fulfill({ json: mode === "leaky" ? leak({ status: leak(body.status) }) : body });
    }
    return route.fulfill({ status: 404, json: { code: "NOT_FOUND" } });
  });
  return seen;
}

async function placeOrder(page: Page) {
  await page.getByRole("button", { name: "One more Chicken pie" }).click();
  await page.getByLabel("Your name").fill("Ayanda");
  await page.getByLabel("Phone number").fill("0825550101");
  await page.getByRole("button", { name: "Place order" }).click();
}

type Visit = {
  name: string; //    snapshot name
  route: string; //   the +page.svelte this covers (for the coverage test)
  url: string;
  state?: { status: string; reason: string | null };
  /** Waits for the honest page's real content (so the check is not run on a blank page). */
  honest: (page: Page) => Promise<void>;
  /** Steps after load, before the check (honest Hub only). */
  act?: (page: Page) => Promise<void>;
};

const VISITS: Visit[] = [
  { name: "eatout-home", route: "eatout", url: "/eatout", honest: async (p) => { await expect(p.getByRole("heading", { name: "EatOut", level: 1 })).toBeVisible(); } },
  { name: "eatout-menu", route: "eatout/[hubId]", url: `/eatout/${HUB}`, honest: async (p) => { await expect(p.locator('[data-item="Lamb curry"]').getByTestId("not-available")).toBeVisible(); } },
  {
    name: "eatout-order-placed", route: "eatout/[hubId]", url: `/eatout/${HUB}`,
    honest: async (p) => { await expect(p.getByTestId("order-status")).toHaveAttribute("data-state", "waiting"); },
    act: async (p) => { await expect(p.getByRole("heading", { name: "Cafe Rosa" })).toBeVisible(); await placeOrder(p); },
  },
  { name: "status-waiting", route: "eatout/[hubId]/status", url: `/eatout/${HUB}/status#${STATUS_TOKEN}`, honest: async (p) => { await expect(p.getByTestId("order-status")).toHaveAttribute("data-state", "waiting"); } },
  { name: "status-accepted", route: "eatout/[hubId]/status", url: `/eatout/${HUB}/status#${STATUS_TOKEN}`, state: { status: "accepted", reason: null }, honest: async (p) => { await expect(p.getByTestId("order-status")).toHaveAttribute("data-state", "accepted"); } },
  { name: "status-declined", route: "eatout/[hubId]/status", url: `/eatout/${HUB}/status#${STATUS_TOKEN}`, state: { status: "declined", reason: "Kitchen closed early" }, honest: async (p) => { await expect(p.getByTestId("order-status")).toContainText("Kitchen closed early"); } },
  { name: "catalogue", route: "catalogue/[hubId]", url: `/catalogue/${HUB}`, honest: async (p) => { await expect(p.getByTestId("result-count")).toHaveText("3 items"); } },
  {
    name: "book-times", route: "eatout/[hubId]/book", url: `/eatout/${HUB}/book`,
    honest: async (p) => { await expect(p.getByTestId("slots")).toContainText("19:00"); },
    act: async (p) => {
      await expect(p.getByRole("heading", { name: "Book a table at Cafe Rosa" })).toBeVisible();
      await p.getByLabel("Day").fill("2026-12-12");
      await p.getByRole("button", { name: "Find times" }).click();
    },
  },
  { name: "reservation-waiting", route: "eatout/[hubId]/reservation", url: `/eatout/${HUB}/reservation#${STATUS_TOKEN}`, honest: async (p) => { await expect(p.getByTestId("reservation-status")).toHaveAttribute("data-state", "waiting"); } },
];

/** The consumer shell as stable text: no comment anchors, one space between tags. */
async function shellHtml(page: Page): Promise<string> {
  const html = await page.getByTestId("consumer-shell").evaluate((el) => el.outerHTML);
  return html.replace(/<!--[\s\S]*?-->/g, "").replace(/>\s+</g, "><").replace(/\s+/g, " ").replace(/></g, ">\n<").trim() + "\n";
}

/**
 * What leaked. The full HTML (head and scripts too) is searched for the private field names, case
 * for case. The planted values are searched in the page's visible part, the consumer shell, since
 * hashed asset names in <head> could hold a digit run by chance.
 */
async function leaks(page: Page): Promise<string[]> {
  const html = await page.content();
  const shell = (await page.getByTestId("consumer-shell").evaluate((el) => el.outerHTML)).toLowerCase();
  return [...FORBIDDEN.filter((s) => html.includes(s)), ...PLANTED_VALUES.filter((s) => shell.includes(s.toLowerCase()))];
}

test("every consumer page has a privacy visit", () => {
  const root = fileURLToPath(new URL("../src/routes/(consumer)", import.meta.url));
  const pages: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name === "+page.svelte") pages.push(relative(root, dir).split(sep).join("/"));
    }
  };
  walk(root);
  expect([...new Set(VISITS.map((v) => v.route))].sort()).toEqual(pages.sort());
});

for (const visit of VISITS) {
  test(`honest Hub: ${visit.name} shows no private field and matches its snapshot`, async ({ page }) => {
    const seen = await publicHub(page, "honest", visit.state);
    await page.goto(visit.url);
    await visit.act?.(page);
    await visit.honest(page);
    expect(await leaks(page)).toEqual([]);
    expect(await shellHtml(page)).toMatchSnapshot(`${visit.name}.html`);
    expect(seen.ownerApi).toEqual([]);
  });

  test(`leaky Hub: ${visit.name} shows neither private names nor their values`, async ({ page }) => {
    const seen = await publicHub(page, "leaky", visit.state);
    await page.goto(visit.url);
    await expect(page.getByTestId("consumer-shell")).toBeVisible();
    if (visit.act) {
      // The planted menu is refused, so there is nothing to order: the page says the menu is closed.
      await expect(page.locator('[data-testid="menu-unavailable"], [data-testid="booking-unavailable"]')).toBeVisible();
    }
    await page.waitForLoadState("networkidle");
    expect(await leaks(page)).toEqual([]);
    expect(seen.ownerApi).toEqual([]);
  });
}

test("leaky Hub: a planted order answer and a planted status are refused, not shown", async ({ page }) => {
  // An honest menu, so the guest can order; then the order and the status answers carry planted fields.
  const seen = await publicHub(page, "honest");
  await page.route(`**/public/v1/hubs/${HUB}/orders`, (route) =>
    route.fulfill({ status: 201, json: { order: { ...leak(placed), lines: placed.lines.map(leak) } } }));
  await page.goto(`/eatout/${HUB}`);
  await placeOrder(page);
  await expect(page.getByTestId("order-problem")).toBeVisible();
  await expect(page.getByTestId("order-confirmation")).toHaveCount(0);
  expect(await leaks(page)).toEqual([]);

  await page.route(`**/public/v1/hubs/${HUB}/orders/status/**`, (route) =>
    route.fulfill({ json: leak({ status: leak(status("accepted").status) }) }));
  await page.goto(`/eatout/${HUB}/status#${STATUS_TOKEN}`);
  await expect(page.getByTestId("order-status")).not.toHaveAttribute("data-state", "accepted");
  await page.waitForLoadState("networkidle");
  expect(await leaks(page)).toEqual([]);
  expect(seen.ownerApi).toEqual([]);
});
