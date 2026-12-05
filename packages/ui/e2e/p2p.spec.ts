// TASK-UI-022 / UI-012: purchase orders and the conflict panel in a real browser, against a mocked Hub API.
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

test.use({ serviceWorkers: "block" });

const TOKEN = "e2e-token-0123456789abcdefghijklmnopqrstuv";
const SUPPLIER = "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";
const BAD = "aaaaaaaa-1111-4111-8111-111111111111"; // has a mismatch
const GOOD = "bbbbbbbb-2222-4222-8222-222222222222"; // clean
const EXC = "eeeeeeee-3333-4333-8333-333333333333";
const LINE = "cccccccc-4444-4444-8444-444444444444";

type Decision = "open" | "resolved" | "disputed";

const summary = (poId: string, totalMinor: number, createdAt: string, decision: Decision | null) => ({
  poId, supplierDid: SUPPLIER, supplierName: poId === BAD ? "Seed Co" : null,
  status: decision === "resolved" || decision === null ? "invoiced" : "received", currency: "ZAR", totalMinor, lineCount: 1,
  openExceptions: decision === "open" ? 1 : 0, disputedExceptions: decision === "disputed" ? 1 : 0,
  sync: decision === "open" ? "conflict" : decision === "disputed" ? "pending" : "synced", createdAt, updatedAt: createdAt,
});
const detail = (poId: string, decision: Decision | null) => ({
  ...summary(poId, poId === BAD ? 25_000 : 9_000, "2026-11-20T00:00:00.000Z", decision),
  lines: [{
    lineId: LINE, sku: "SEED", description: "Maize seed", quantity: 10, unitPriceMinor: 2_500, lineTotalMinor: 25_000, received: 10, invoiced: 10,
    match: decision === "open" ? "exception" : decision === "disputed" ? "disputed" : decision === "resolved" ? "resolved" : "matched",
  }],
  grns: [{ grnId: "dddddddd-5555-4555-8555-555555555555", receivedAt: "2026-12-05T08:00:00.000Z", notes: "Dock 2", lines: [{ lineId: LINE, sku: "SEED", received: 10 }] }],
  invoices: [{ invoiceId: "ffffffff-6666-4666-8666-666666666666", invoiceNumber: "INV-7", issuedAt: "2026-12-06T00:00:00.000Z", totalMinor: 26_000 }],
  exceptions: decision === null ? [] : [{
    exceptionId: EXC, lineId: LINE, sku: "SEED", invoiceNumber: "INV-7", field: "price", poValue: 2_500, grnValue: 2_500, invoiceValue: 2_600,
    status: decision, createdAt: "2026-12-06T00:00:00.000Z", resolvedAt: decision === "open" ? null : "2026-12-07T00:00:00.000Z",
  }],
});

async function hub(page: Page, hubStatus: "active" | "suspended" = "active") {
  const state = { decision: "open" as Decision, posts: [] as string[] };
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (route.request().headers()["authorization"] !== `Bearer ${TOKEN}`) return json({ code: "UNAUTHORIZED" }, 401);
    if (url.pathname === "/api/hub") return json({ name: "Test Hub", vertical: "Farm", status: hubStatus, networkMode: "online" });
    if (url.pathname === "/api/p2p/orders") {
      return json({ orders: [summary(GOOD, 9_000, "2026-11-25T00:00:00.000Z", null), summary(BAD, 25_000, "2026-11-20T00:00:00.000Z", state.decision)] });
    }
    if (url.pathname === `/api/p2p/orders/${BAD}`) return json({ order: detail(BAD, state.decision) });
    if (url.pathname === `/api/p2p/orders/${GOOD}`) return json({ order: detail(GOOD, null) });
    const decide = /^\/api\/p2p\/exceptions\/([^/]+)\/(resolve|dispute)$/.exec(url.pathname);
    if (decide && route.request().method() === "POST" && decide[1] === EXC) {
      state.posts.push(decide[2]!);
      state.decision = decide[2] === "resolve" ? "resolved" : "disputed";
      return json({ exceptionId: EXC, poId: BAD, poStatus: decide[2] === "resolve" ? "invoiced" : "received" });
    }
    return json({ code: "NOT_FOUND" }, 404);
  });
  return state;
}
const open = (page: Page, path: string) => page.goto(`${path}#token=${TOKEN}`);

test("a PO with a match exception shows the alert; a clean PO does not", async ({ page }) => {
  await hub(page);
  await open(page, `/hub/p2p/${BAD}`);
  await expect(page.getByTestId("match-exception-alert")).toBeVisible();
  await expect(page.getByTestId("match-exception-alert")).toContainText("1 invoice mismatch needs");
  await expect(page.locator('[data-sku="SEED"] [data-match="exception"]')).toHaveText(/Mismatch/);
  await expect(page.locator('main header [data-sync="conflict"]')).toHaveText(/Conflict/);
  await expect(page.getByTestId("hub-name")).toContainText("Seed Co"); // the supplier's signed name, with its DID
  await expect(page.getByTestId("hub-name")).toHaveAttribute("title", SUPPLIER);

  await page.getByRole("link", { name: "All purchase orders" }).click();
  await page.getByRole("link", { name: GOOD.slice(0, 8) }).click();
  await expect(page.getByTestId("po-lines")).toBeVisible();
  await expect(page.getByTestId("match-exception-alert")).toHaveCount(0);
  await expect(page.getByTestId("exception-list")).toHaveCount(0);
  await expect(page.locator('main [data-sync="synced"]')).toHaveText(/Synced/);
});

test("conflict: Review opens the panel with the diff; Accept local closes it and the record turns pending", async ({ page }) => {
  const state = await hub(page);
  await open(page, `/hub/p2p/${BAD}`);
  const item = page.getByTestId("exception-item");
  await expect(item.locator('[data-sync="conflict"]')).toBeVisible();
  const reviewButton = item.getByRole("button", { name: /Review/ });
  await reviewButton.click();

  const panel = page.getByTestId("conflict-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Unit price differs on SEED" })).toBeVisible();
  await expect(panel.getByRole("columnheader", { name: "Your order and receipt" })).toBeVisible();
  await expect(panel.getByRole("columnheader", { name: "Supplier invoice INV-7" })).toBeVisible();
  const priceRow = panel.getByRole("row", { name: /Unit price/ });
  await expect(priceRow).toContainText("R 25.00");
  await expect(priceRow).toContainText("R 26.00");
  await expect(priceRow).toContainText("differs");
  await expect(panel.getByRole("row", { name: /Item/ })).toContainText("same");

  await panel.getByRole("button", { name: "Accept local" }).click();
  await expect(panel).toBeHidden();
  expect(state.posts).toEqual(["dispute"]);
  await expect(item.locator('[data-sync="pending"]')).toHaveText(/Pending/);
  await expect(item).toContainText("Disputed: our figures kept");
  await expect(page.locator('main header [data-sync="pending"]')).toBeVisible();
  await expect(page.locator('[data-sku="SEED"] [data-match="disputed"]')).toHaveText(/Disputed/);
  await expect(page.getByTestId("match-exception-alert")).toHaveCount(0);
  await expect(page.getByTestId("po-status")).toHaveText("Received");
});

test("conflict: from the list, Accept remote accepts the invoice and the record is synced", async ({ page }) => {
  const state = await hub(page);
  await open(page, "/hub/p2p");
  await page.getByRole("link", { name: `Review order ${BAD.slice(0, 8)}` }).click();
  const panel = page.getByTestId("conflict-panel");
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Accept remote" }).click();
  await expect(panel).toBeHidden();
  expect(state.posts).toEqual(["resolve"]);
  await expect(page.getByTestId("exception-item").locator('[data-sync="synced"]')).toBeVisible();
  await expect(page.getByTestId("po-status")).toHaveText("Invoiced");
});

test("the panel keeps focus inside, Esc closes it without a choice, and focus goes back", async ({ page }) => {
  const state = await hub(page);
  await open(page, `/hub/p2p/${BAD}`);
  const reviewButton = page.getByTestId("exception-item").getByRole("button", { name: /Review/ });
  await reviewButton.click();
  const panel = page.getByTestId("conflict-panel");
  await expect(panel).toBeVisible();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    expect(await panel.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(reviewButton).toBeFocused();
  expect(state.posts).toEqual([]);
  await expect(page.getByTestId("exception-item").locator('[data-sync="conflict"]')).toBeVisible();
});

test("a suspended Hub: the panel opens but both choices are disabled", async ({ page }) => {
  const state = await hub(page, "suspended");
  await open(page, `/hub/p2p/${BAD}`);
  await page.getByRole("button", { name: "Review and resolve" }).click();
  const panel = page.getByTestId("conflict-panel");
  await expect(panel.getByTestId("read-only-note")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Accept local" })).toBeDisabled();
  await expect(panel.getByRole("button", { name: "Accept remote" })).toBeDisabled();
  expect(state.posts).toEqual([]);
});

test("accessibility: the open conflict panel has no critical or serious axe violations", async ({ page }) => {
  test.setTimeout(90_000); // axe is slow on a busy machine
  await hub(page);
  await open(page, `/hub/p2p/${BAD}`);
  await page.getByTestId("exception-item").getByRole("button", { name: /Review/ }).click();
  await expect(page.getByTestId("conflict-panel")).toBeVisible();
  const results = await new AxeBuilder({ page }).include('[data-testid="conflict-panel"]').analyze();
  const bad = results.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
});

test("the list sorts by value and by age from the column headers", async ({ page }) => {
  await hub(page);
  await open(page, "/hub/p2p");
  const first = () => page.getByTestId("po-row").first();
  await expect(first()).toHaveAttribute("data-po", GOOD); // newest first
  await page.getByTestId("sort-value").click();
  await expect(page).toHaveURL(/sort=value&dir=asc/);
  await expect(first()).toHaveAttribute("data-po", GOOD); // R 90.00 before R 250.00
  await page.getByTestId("sort-value").click();
  await expect(first()).toHaveAttribute("data-po", BAD);
  await expect(page.getByRole("columnheader", { name: /Value/ })).toHaveAttribute("aria-sort", "descending");
  await page.getByTestId("sort-age").click();
  await expect(first()).toHaveAttribute("data-po", GOOD);
});
