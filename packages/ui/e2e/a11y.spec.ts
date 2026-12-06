// TASK-UI-050: an axe audit of every page in both groups, keyboard order through the nav rail, and
// reduced motion. Every page is loaded against one mocked Hub (owner API and public API) holding a
// record of each kind, so detail pages render their real content, not an empty state.
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

test.use({ serviceWorkers: "block" });
test.describe.configure({ timeout: 90_000 });

const TOKEN = "e2e-token-0123456789abcdefghijklmnopqrstuv";
const HUB = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const ID = {
  plan: "3f1c1d2e-8a4b-4c3d-9e5f-1a2b3c4d5e6f", bom: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", po: "aaaaaaaa-1111-4111-8111-111111111111",
  order: "bbbbbbbb-2222-4222-8222-222222222222", invoice: "cccccccc-3333-4333-8333-333333333333", shipment: "dddddddd-4444-4444-8444-444444444444",
  line: "eeeeeeee-5555-4555-8555-555555555555", item: "ffffffff-6666-4666-8666-666666666666", exc: "12345678-1234-4234-8234-123456789abc",
};
const SUPPLIER = "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";
const T = "2026-12-01T08:00:00.000Z";
const STATUS_TOKEN = "fake-status-token-for-tests";

const plan = { planId: ID.plan, bomId: ID.bom, bomName: "Chair", targetQty: 10, unit: "ea", scheduledAt: T, status: "active", updatedAt: T };
const leaf = (componentId: string, cost: number) => ({ nodeId: `${componentId}-n`, componentId, quantity: 1, unit: "ea", cost, unpriced: false, substituted: false, children: [] });
const po = { poId: ID.po, supplierDid: SUPPLIER, supplierName: "Seed Co", status: "received", currency: "ZAR", totalMinor: 25_000, lineCount: 1, openExceptions: 1, disputedExceptions: 0, sync: "conflict", createdAt: T, updatedAt: T };
const order = { orderId: ID.order, customerRef: "EO-7K2Q9M", customerDid: null, variant: "Standard", status: "draft", currency: "ZAR", totalMinor: 9_000, lineCount: 1, lease: null, createdAt: T, updatedAt: T };
const invoiceSummary = { invoiceId: ID.invoice, invoiceNumber: "SI-001", status: "issued", totalMinor: 9_000, issuedAt: T, dueAt: null, amendmentCount: 1 };
const RES_SETTINGS = {
  timeZone: "Africa/Johannesburg", slotMinutes: 60, seatsPerSlot: 10, maxParty: 6, daysAhead: 30, minNoticeMinutes: 120,
  hours: [{ weekday: 6, opens: "18:00", closes: "21:00" }],
};
const menuItem = { itemId: ID.item, name: "Tomato soup", description: "With bread", category: "Starters", priceMinor: 6_500, currency: "ZAR", available: true };

function ownerApi(path: string, vertical: string, status: string): unknown {
  switch (path) {
    case "/api/hub": return { name: "Test Hub", vertical, status, networkMode: "online" };
    case "/api/events": return null;
    case "/api/onboarding": return { status, vertical, seatBlocksPurchased: 0, purchasePending: false, seednodeConfigured: true, seatsPerBlock: 5, blockPriceZAR: 100 };
    case "/api/p2i/plans": return { plans: [plan] };
    case `/api/p2i/plans/${ID.plan}`: return { plan: { ...plan, createdAt: T, bomVariant: "Standard" } };
    case "/api/p2i/inventory": return { entries: [{ id: ID.line, sku: "STEEL", description: "Steel bar", kind: "receipt", reason: "purchase", qty: 4, unit: "ea", lotId: null, sourceRef: null, createdAt: T }], lotTracking: false, pendingChanges: 0 };
    case "/api/bom": return { boms: [{ bomId: ID.bom, name: "Chair", variant: "Standard", version: 1, createdAt: T, nodeCount: 3 }] };
    case `/api/bom/${ID.bom}`: return { bom: { bomId: ID.bom, name: "Chair", variant: "Standard", version: 1, createdAt: T, totalCost: 120, portionCost: null, labourMinutes: null, unpricedComponents: [], tree: { ...leaf("CHAIR", 120), children: [leaf("FRAME", 100), leaf("SEAT", 20)] } } };
    case "/api/p2p/orders": return { orders: [po] };
    case `/api/p2p/orders/${ID.po}`: return { order: {
      ...po,
      lines: [{ lineId: ID.line, sku: "SEED", description: "Maize seed", quantity: 10, unitPriceMinor: 2_500, lineTotalMinor: 25_000, received: 10, invoiced: 10, match: "exception" }],
      grns: [{ grnId: ID.shipment, receivedAt: T, notes: null, lines: [{ lineId: ID.line, sku: "SEED", received: 10 }] }],
      invoices: [{ invoiceId: ID.invoice, invoiceNumber: "INV-7", issuedAt: T, totalMinor: 26_000 }],
      exceptions: [{ exceptionId: ID.exc, lineId: ID.line, sku: "SEED", invoiceNumber: "INV-7", field: "price", poValue: 2_500, grnValue: 2_500, invoiceValue: 2_600, status: "open", createdAt: T, resolvedAt: null }],
    } };
    case "/api/o2c/orders": return { orders: [order] };
    case `/api/o2c/orders/${ID.order}`: return { order: {
      ...order, lines: [{ lineId: ID.line, sku: `menu:${ID.item}`, description: "Tomato soup", quantity: 1, unitPriceMinor: 9_000, lineTotalMinor: 9_000, dispatched: 0 }],
      dispatches: [], invoices: [invoiceSummary], guest: { reference: "EO-7K2Q9M", guestName: "Ayanda", guestPhone: "0825550101", note: null, decision: "waiting", declineReason: null },
    } };
    case `/api/o2c/invoices/${ID.invoice}`: return { invoice: {
      ...invoiceSummary, orderId: ID.order, orderVariant: "Standard", customerRef: "EO-7K2Q9M", currency: "ZAR",
      lines: [{ invoiceLineId: ID.line, sku: "SOUP", description: "Tomato soup", quantity: 1, unitPriceMinor: 9_000, lineTotalMinor: 9_000 }],
      amendments: [{ amendmentId: ID.exc, invoiceLineId: ID.line, sku: "SOUP", field: "price", oldValue: 10_000, newValue: 9_000, reason: "Loyalty discount", amendedBy: "Thandi", amendedAt: T }],
    } };
    case "/api/supply-chain/shipments": return { shipments: [{ shipmentId: ID.shipment, eventCount: 2, pendingCount: 1, latestKind: "in_transit", latestAt: T, dispatchedAt: T, waitingFor: 3, sync: "pending" }] };
    case `/api/supply-chain/shipments/${ID.shipment}`: return { timeline: { shipmentId: ID.shipment, eventCount: 2, pendingCount: 1, sync: "pending", steps: [
      { kind: "event", sequenceNumber: 1, eventKind: "dispatched", reportedBy: { did: SUPPLIER, name: "Seed Co" }, goingTo: { did: SUPPLIER, name: null }, location: null, occurredAt: T, inChain: true },
      { kind: "gap", from: 2, to: 2 },
      { kind: "event", sequenceNumber: 3, eventKind: "received", reportedBy: { did: SUPPLIER, name: null }, goingTo: { did: SUPPLIER, name: null }, location: "Depot", occurredAt: T, inChain: false },
    ] } };
    case "/api/menu": return { items: [{ ...menuItem, position: 0, updatedAt: T }] };
    case "/api/reservations/settings": return { settings: RES_SETTINGS };
    case "/api/reservations": return { reservations: [{
      reservationId: ID.exc, reference: "RS-7K2Q9M", date: "2026-12-12", time: "19:00", partySize: 4, guestName: "Ayanda", guestPhone: "0825550101",
      note: "Window seat", state: "waiting", declineReason: null, createdAt: T, decidedAt: null,
    }] };
    default: return undefined;
  }
}

function publicApi(path: string): unknown {
  switch (path) {
    case `/public/v1/hubs/${HUB}/menu`: return { hub: { name: "Cafe Rosa" }, items: [menuItem, { ...menuItem, itemId: ID.line, name: "Lamb curry", available: false }] };
    case `/public/v1/hubs/${HUB}/catalogue`: return { hub: { name: "Cafe Rosa" }, categories: ["Starters"], total: 1, items: [menuItem] };
    case `/public/v1/hubs/${HUB}/orders/status/${STATUS_TOKEN}`: return { status: { reference: "EO-7K2Q9M", state: "waiting", reason: null, decidedAt: null } };
    case `/public/v1/hubs/${HUB}/reservations/status/${STATUS_TOKEN}`:
      return { status: { reference: "RS-7K2Q9M", state: "waiting", reason: null, decidedAt: null, date: "2026-12-12", time: "19:00", partySize: 4 } };
    default: return undefined;
  }
}

async function mockHub(page: Page, vertical = "Manufacturer", status = "active") {
  await page.route(/\/(api|public)\//, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/public/")) {
      const body = publicApi(url.pathname);
      return body === undefined ? route.fulfill({ status: 404, json: { code: "NOT_FOUND" } }) : route.fulfill({ status: 200, json: body });
    }
    if (route.request().headers()["authorization"] !== `Bearer ${TOKEN}`) return route.fulfill({ status: 401, json: { code: "UNAUTHORIZED" } });
    if (url.pathname === "/api/events") {
      return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: `data: ${JSON.stringify({ type: "snapshot", networkMode: "online", status, queued: 0 })}\n\n` });
    }
    const body = ownerApi(url.pathname, vertical, status);
    return body === undefined ? route.fulfill({ status: 404, json: { code: "NOT_FOUND" } }) : route.fulfill({ status: 200, json: body });
  });
}

type Audit = { route: string; url: string; vertical?: string; status?: string; ready: (page: Page) => Promise<void> };
const heading = (name: string | RegExp) => async (page: Page) => { await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible(); };

// One entry per +page.svelte, named by its route file. The coverage test below fails when a page
// is added without an entry here.
const AUDITS: Audit[] = [
  { route: "(operator)/(hub)/hub", url: "/hub", ready: heading(/Test Hub|Overview|Welcome/) },
  { route: "(operator)/(hub)/hub/agent", url: "/hub/agent", ready: async (p) => { await expect(p.getByLabel("Message to the agent")).toBeVisible(); } },
  { route: "(operator)/(hub)/hub/bom", url: "/hub/bom", ready: heading("Bills of materials") },
  { route: "(operator)/(hub)/hub/bom/[id]", url: `/hub/bom/${ID.bom}`, ready: async (p) => { await expect(p.getByTestId("bom-tree")).toBeVisible(); } },
  { route: "(operator)/(hub)/hub/menu", url: "/hub/menu", vertical: "Eatery", ready: heading("Guest menu") },
  { route: "(operator)/(hub)/hub/o2c", url: "/hub/o2c", ready: heading("Sales orders") },
  { route: "(operator)/(hub)/hub/o2c/[id]", url: `/hub/o2c/${ID.order}`, vertical: "Eatery", ready: async (p) => { await expect(p.getByTestId("guest-decide")).toBeVisible(); } },
  { route: "(operator)/(hub)/hub/o2c/invoices/[id]", url: `/hub/o2c/invoices/${ID.invoice}`, ready: async (p) => { await expect(p.getByTestId("amendment-history")).toBeVisible(); } },
  { route: "(operator)/(hub)/hub/p2i/inventory", url: "/hub/p2i/inventory", ready: heading("Inventory log") },
  { route: "(operator)/(hub)/hub/p2i/plans", url: "/hub/p2i/plans", ready: heading("Production plans") },
  { route: "(operator)/(hub)/hub/p2i/plans/[id]", url: `/hub/p2i/plans/${ID.plan}`, ready: heading(/plan/i) },
  { route: "(operator)/(hub)/hub/p2p", url: "/hub/p2p", ready: heading("Purchase orders") },
  { route: "(operator)/(hub)/hub/p2p/[id]", url: `/hub/p2p/${ID.po}`, ready: async (p) => { await expect(p.getByTestId("match-exception-alert")).toBeVisible(); } },
  { route: "(operator)/(hub)/hub/supply-chain", url: "/hub/supply-chain", ready: heading("Shipments") },
  { route: "(operator)/(hub)/hub/supply-chain/[id]", url: `/hub/supply-chain/${ID.shipment}`, ready: async (p) => { await expect(p.getByTestId("custody-gap")).toBeVisible(); } },
  { route: "(operator)/onboarding", url: "/onboarding", status: "draft", ready: async (p) => { await expect(p.getByTestId("vertical")).toBeVisible(); } },
  { route: "(operator)/closed", url: "/closed", status: "terminated", ready: heading("This Hub is closed") },
  { route: "(operator)", url: "/", ready: async (p) => { await expect(p).toHaveURL(/\/hub$/); await heading(/Test Hub|Overview|Welcome/)(p); } },
  { route: "(consumer)/eatout", url: "/eatout", ready: heading("EatOut") },
  { route: "(consumer)/eatout/[hubId]", url: `/eatout/${HUB}`, ready: heading("Cafe Rosa") },
  { route: "(consumer)/eatout/[hubId]/status", url: `/eatout/${HUB}/status#${STATUS_TOKEN}`, ready: async (p) => { await expect(p.getByTestId("order-status")).toHaveAttribute("data-state", "waiting"); } },
  { route: "(consumer)/catalogue/[hubId]", url: `/catalogue/${HUB}`, ready: heading("Cafe Rosa") },
  { route: "(consumer)/eatout/[hubId]/book", url: `/eatout/${HUB}/book`, ready: heading("Book a table at Cafe Rosa") },
  { route: "(consumer)/eatout/[hubId]/reservation", url: `/eatout/${HUB}/reservation#${STATUS_TOKEN}`, ready: async (p) => { await expect(p.getByTestId("reservation-status")).toHaveAttribute("data-state", "waiting"); } },
  { route: "(operator)/(hub)/hub/reservations", url: "/hub/reservations?date=2026-12-12", vertical: "Eatery", ready: async (p) => { await expect(p.getByTestId("reservation-row")).toBeVisible(); } },
];

test("every page has an audit entry", () => {
  const root = fileURLToPath(new URL("../src/routes", import.meta.url));
  const pages: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name === "+page.svelte") pages.push(relative(root, dir).split(sep).join("/"));
    }
  };
  walk(root);
  expect(AUDITS.map((a) => a.route).sort()).toEqual(pages.sort());
});

for (const audit of AUDITS) {
  test(`axe: ${audit.url} has no critical or serious violations`, async ({ page }) => {
    await mockHub(page, audit.vertical, audit.status);
    const operator = audit.route.startsWith("(operator)");
    await page.goto(operator ? `${audit.url}#token=${TOKEN}` : audit.url);
    await audit.ready(page);
    const results = await new AxeBuilder({ page }).analyze();
    const bad = results.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
    expect(bad.map((v) => `${v.impact} ${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
  });
}

test("keyboard: Tab goes through the nav rail in the order it is shown", async ({ page }) => {
  await mockHub(page);
  await page.goto(`/hub#token=${TOKEN}`);
  const nav = page.getByRole("navigation").first();
  await expect(nav.getByRole("link").nth(3)).toBeVisible();
  const links = await nav.getByRole("link").allTextContents();
  expect(links.length).toBeGreaterThan(3);
  await nav.getByRole("link").first().focus();
  const seen: string[] = [];
  for (let i = 0; i < links.length; i++) {
    seen.push(((await page.evaluate(() => document.activeElement?.textContent)) ?? "").trim());
    await page.keyboard.press("Tab");
  }
  expect(seen).toEqual(links.map((l) => l.trim()));
});

test("reduced motion: the waiting spinner does not spin, and transitions are instant", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mockHub(page, "Farm", "draft");
  await page.route("**/api/onboarding/seat-block", () => new Promise(() => {})); // stays waiting
  await page.goto(`/onboarding#token=${TOKEN}`);
  await page.getByRole("button", { name: "Next: seats" }).click();
  await page.getByRole("button", { name: "Buy 1 seat block" }).click();
  const spinner = page.getByTestId("seats-waiting").locator("span").first();
  await expect(page.getByTestId("seats-waiting")).toBeVisible();
  const motion = await spinner.evaluate((el) => {
    const s = getComputedStyle(el);
    return { name: s.animationName, duration: s.animationDuration };
  });
  expect(motion.name === "none" || parseFloat(motion.duration) <= 0.0001).toBe(true);
  const button = page.getByRole("button", { name: "Back" });
  const transition = await button.evaluate((el) => getComputedStyle(el).transitionDuration);
  expect(transition.split(",").every((d) => parseFloat(d) <= 0.0001)).toBe(true);

  await page.emulateMedia({ reducedMotion: "no-preference" });
  const spinning = await spinner.evaluate((el) => getComputedStyle(el).animationName);
  expect(spinning).not.toBe("none");
});
