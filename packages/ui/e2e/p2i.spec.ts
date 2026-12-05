// TASK-UI-020: P2I views in a real browser, against a mocked Hub API.
import { test, expect, type Page } from "@playwright/test";

// The service worker would answer /api/ itself; page.route needs to see those requests.
test.use({ serviceWorkers: "block" });

const TOKEN = "e2e-token-0123456789abcdefghijklmnopqrstuv";
const PLAN = "3f1c1d2e-8a4b-4c3d-9e5f-1a2b3c4d5e6f";
const BOM = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const LOT = "11111111-2222-4333-8444-555555555555";

const plan = { planId: PLAN, bomId: BOM, bomName: "Chair", targetQty: 10, unit: "ea", scheduledAt: "2026-12-05T08:00:00.000Z", status: "active", updatedAt: "2026-12-01T00:00:00.000Z" };
const entry = (lotId: string | null) => ({ id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", sku: "MAIZE", description: "Maize", kind: "receipt", reason: "production", qty: 40, unit: "kg", lotId, sourceRef: null, createdAt: "2026-12-02T09:30:00.000Z" });

async function hub(page: Page, vertical: string, opts: { lotTracking?: boolean; pending?: number; legs?: number } = {}) {
  const seen: string[] = [];
  let status = "active";
  const legs = () => opts.legs ?? 100;
  const requirements = () => ({
    planId: PLAN, status, ready: status === "active" && legs() >= 40,
    output: { sku: "CHAIR", description: "Chair", quantity: 10, unit: "ea", lotTracked: false },
    components: [{ sku: "LEG", description: "Leg", required: 40, available: legs(), unit: "ea" }],
    problems: legs() >= 40 ? [] : [{ kind: "short", sku: "LEG", required: 40, available: legs() }],
  });
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    seen.push(`${route.request().method()} ${url.pathname}${url.search}`.replace(/^GET /, ""));
    if (route.request().headers()["authorization"] !== `Bearer ${TOKEN}`) return route.fulfill({ status: 401, json: { code: "UNAUTHORIZED" } });
    const json = (body: unknown, code = 200) => route.fulfill({ status: code, json: body });
    if (url.pathname === "/api/hub") return json({ name: "Test Hub", vertical, status: "active", networkMode: "online" });
    if (url.pathname === "/api/p2i/plans") return json({ plans: url.searchParams.get("status") === "draft" ? [] : [plan] });
    if (url.pathname === `/api/p2i/plans/${PLAN}`) return json({ plan: { ...plan, status, createdAt: "2026-11-30T00:00:00.000Z", bomVariant: "Standard" } });
    if (url.pathname === `/api/p2i/plans/${PLAN}/requirements`) return json({ requirements: requirements() });
    if (url.pathname === `/api/p2i/plans/${PLAN}/execute` && route.request().method() === "POST") {
      if (!requirements().ready) return json({ code: "PLAN_NOT_READY", problems: requirements().problems }, 409);
      status = "completed";
      return json({ planId: PLAN, status: "completed", lotId: null });
    }
    if (url.pathname === "/api/p2i/inventory") return json({ entries: [entry(opts.lotTracking ? LOT : null)], lotTracking: opts.lotTracking ?? false, pendingChanges: opts.pending ?? 0 });
    if (url.pathname === `/api/p2i/lots/${LOT}`) return json({ lot: { lotId: LOT, sku: "MAIZE", description: "Maize", quantity: 40, unit: "kg", producedAt: "2026-12-02T00:00:00.000Z", expiresAt: null } });
    return route.fulfill({ status: 404, json: { code: "NOT_FOUND" } });
  });
  return seen;
}
const open = (page: Page, path: string) => page.goto(`${path}#token=${TOKEN}`);

test("Reseller Hub: the P2I route is not available (403) and the menu has no P2I item", async ({ page }) => {
  await hub(page, "Reseller");
  await open(page, "/hub/p2i/plans");
  await expect(page.getByRole("heading", { name: "Not available" })).toBeVisible();
  await expect(page.getByTestId("error-message")).toContainText("not available for this kind of Hub");
  await open(page, "/hub");
  await expect(page.getByRole("link", { name: "Bills of materials" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Plan to inventory" })).toHaveCount(0);
});

test("Manufacturer Hub: plans list, status filter, plan detail and inventory without a lot column", async ({ page }) => {
  const seen = await hub(page, "Manufacturer");
  await open(page, "/hub");
  await page.getByRole("link", { name: "Plan to inventory" }).click();
  await expect(page.getByTestId("plans-table")).toContainText("Chair");
  await page.getByRole("link", { name: "draft", exact: true }).click();
  await expect(page.getByText("No production plans with status draft.")).toBeVisible();
  expect(seen).toContain("/api/p2i/plans?status=draft");

  await page.getByRole("link", { name: "all", exact: true }).click();
  await page.getByRole("link", { name: PLAN.slice(0, 8) }).click();
  await expect(page.getByTestId("plan-detail")).toContainText("10 ea");
  await expect(page.getByTestId("plan-needs")).toContainText("LEG");
  await expect(page.getByRole("button", { name: "Execute plan" })).toBeEnabled();

  await page.getByRole("link", { name: "Inventory log" }).click();
  await expect(page.getByTestId("inventory-table")).toContainText("MAIZE");
  await expect(page.getByTestId("lot-column")).toHaveCount(0);
  await expect(page.locator("[data-sync=synced]")).toBeVisible();
});

test("Farm Hub: the lot column shows, a lot opens in a drawer, and filters reach the Hub", async ({ page }) => {
  const seen = await hub(page, "Farm", { lotTracking: true, pending: 2 });
  await open(page, "/hub/p2i/inventory");
  await expect(page.getByTestId("lot-column")).toBeVisible();
  await expect(page.locator("[data-sync=pending]")).toBeVisible();

  await page.getByRole("button", { name: LOT.slice(0, 8) }).click();
  const drawer = page.getByTestId("lot-drawer");
  await expect(drawer).toContainText("40 kg");
  await expect(drawer).toContainText("No expiry");
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);

  await page.getByLabel("Product (SKU)").fill("MAIZE");
  await page.getByLabel("Reason").selectOption("production");
  await page.getByLabel("From").fill("2026-12-01");
  await page.getByRole("button", { name: "Filter" }).click();
  await expect.poll(() => seen.some((s) => s.startsWith("/api/p2i/inventory?sku=MAIZE&reason=production&from=2026-12-01T00%3A00%3A00.000Z"))).toBe(true);
});

test("Execute plan: asks once, runs, and the plan shows completed", async ({ page }) => {
  const seen = await hub(page, "Manufacturer");
  await open(page, `/hub/p2i/plans/${PLAN}`);
  await page.getByRole("button", { name: "Execute plan" }).click();
  await expect(page.getByText("Run it now?")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(seen).not.toContain(`POST /api/p2i/plans/${PLAN}/execute`);

  await page.getByRole("button", { name: "Execute plan" }).click();
  await page.getByRole("button", { name: "Yes, run the plan" }).click();
  await expect(page.getByTestId("plan-message")).toContainText("The goods are in stock");
  await expect(page.getByTestId("plan-status")).toHaveText("completed");
  await expect(page.getByRole("button", { name: "Execute plan" })).toHaveCount(0);
  expect(seen.filter((s) => s === `POST /api/p2i/plans/${PLAN}/execute`)).toHaveLength(1);
});

test("Execute plan: a short part is named and the button stays off", async ({ page }) => {
  const seen = await hub(page, "Manufacturer", { legs: 7 });
  await open(page, `/hub/p2i/plans/${PLAN}`);
  await expect(page.getByTestId("plan-problems")).toContainText("LEG: needs 40, only 7 free.");
  await expect(page.locator('[data-sku="LEG"]')).toContainText("(short)");
  await expect(page.getByRole("button", { name: "Execute plan" })).toBeDisabled();
  expect(seen.some((s) => s.startsWith("POST "))).toBe(false);
});
