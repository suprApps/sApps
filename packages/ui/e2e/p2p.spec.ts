// TASK-UI-022: purchase orders in a real browser, against a mocked Hub API.
import { test, expect, type Page } from "@playwright/test";

test.use({ serviceWorkers: "block" });

const TOKEN = "e2e-token-0123456789abcdefghijklmnopqrstuv";
const SUPPLIER = "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";
const BAD = "aaaaaaaa-1111-4111-8111-111111111111"; // has a mismatch
const GOOD = "bbbbbbbb-2222-4222-8222-222222222222"; // clean
const EXC = "eeeeeeee-3333-4333-8333-333333333333";
const LINE = "cccccccc-4444-4444-8444-444444444444";

const summary = (poId: string, totalMinor: number, createdAt: string, open: number) => ({
  poId, supplierDid: SUPPLIER, supplierName: poId === BAD ? "Seed Co" : null, status: open > 0 ? "received" : "invoiced", currency: "ZAR", totalMinor, lineCount: 1,
  openExceptions: open, sync: open > 0 ? "conflict" : "synced", createdAt, updatedAt: createdAt,
});
const detail = (poId: string, open: boolean, resolved: boolean) => ({
  ...summary(poId, poId === BAD ? 25_000 : 9_000, "2026-11-20T00:00:00.000Z", open ? 1 : 0),
  lines: [{ lineId: LINE, sku: "SEED", description: "Maize seed", quantity: 10, unitPriceMinor: 2_500, lineTotalMinor: 25_000, received: 10, invoiced: 10, match: open ? "exception" : resolved ? "resolved" : "matched" }],
  grns: [{ grnId: "dddddddd-5555-4555-8555-555555555555", receivedAt: "2026-12-05T08:00:00.000Z", notes: "Dock 2", lines: [{ lineId: LINE, sku: "SEED", received: 10 }] }],
  invoices: [{ invoiceId: "ffffffff-6666-4666-8666-666666666666", invoiceNumber: "INV-7", issuedAt: "2026-12-06T00:00:00.000Z", totalMinor: 26_000 }],
  exceptions: poId === BAD ? [{
    exceptionId: EXC, lineId: LINE, sku: "SEED", invoiceNumber: "INV-7", field: "price", poValue: 2_500, grnValue: 2_500, invoiceValue: 2_600,
    status: open ? "open" : "resolved", createdAt: "2026-12-06T00:00:00.000Z", resolvedAt: open ? null : "2026-12-07T00:00:00.000Z",
  }] : [],
});

async function hub(page: Page, hubStatus: "active" | "suspended" = "active") {
  const state = { resolved: false, posts: 0 };
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (route.request().headers()["authorization"] !== `Bearer ${TOKEN}`) return json({ code: "UNAUTHORIZED" }, 401);
    if (url.pathname === "/api/hub") return json({ name: "Test Hub", vertical: "Farm", status: hubStatus, networkMode: "online" });
    if (url.pathname === "/api/p2p/orders") {
      return json({ orders: [summary(GOOD, 9_000, "2026-11-25T00:00:00.000Z", 0), summary(BAD, 25_000, "2026-11-20T00:00:00.000Z", state.resolved ? 0 : 1)] });
    }
    if (url.pathname === `/api/p2p/orders/${BAD}`) return json({ order: detail(BAD, !state.resolved, state.resolved) });
    if (url.pathname === `/api/p2p/orders/${GOOD}`) return json({ order: detail(GOOD, false, false) });
    if (url.pathname === `/api/p2p/exceptions/${EXC}/resolve` && route.request().method() === "POST") {
      state.posts++;
      state.resolved = true;
      return json({ exceptionId: EXC, poId: BAD, poStatus: "invoiced" });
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
  await expect(page.locator('main [data-sync="conflict"]')).toHaveText(/Conflict/);
  await expect(page.getByTestId("hub-name")).toContainText("Seed Co"); // the supplier's signed name, with its DID
  await expect(page.getByTestId("hub-name")).toHaveAttribute("title", SUPPLIER);

  await page.getByRole("link", { name: "All purchase orders" }).click();
  await page.getByRole("link", { name: GOOD.slice(0, 8) }).click();
  await expect(page.getByTestId("po-lines")).toBeVisible();
  await expect(page.getByTestId("match-exception-alert")).toHaveCount(0);
  await expect(page.locator('main [data-sync="synced"]')).toHaveText(/Synced/);
});

test("conflict: the review panel opens with the difference, and Resolve clears it", async ({ page }) => {
  const state = await hub(page);
  await open(page, "/hub/p2p");
  await page.getByRole("link", { name: `Review order ${BAD.slice(0, 8)}` }).click();
  const panel = page.getByTestId("conflict-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Unit price differs on SEED");
  await expect(panel.getByRole("row", { name: /Invoice INV-7 price/ })).toContainText("R 26.00");
  await expect(panel.getByRole("row", { name: /Invoice INV-7 price/ })).toContainText("differs");

  await panel.getByRole("button", { name: "Resolve" }).click();
  await expect(panel).toContainText("No open mismatches");
  expect(state.posts).toBe(1);
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(page.getByTestId("match-exception-alert")).toHaveCount(0);
  await expect(page.getByTestId("po-status")).toHaveText("Invoiced");
});

test("the alert's button opens the panel; a suspended Hub cannot resolve", async ({ page }) => {
  const state = await hub(page, "suspended");
  await open(page, `/hub/p2p/${BAD}`);
  await page.getByRole("button", { name: "Review and resolve" }).click();
  const panel = page.getByTestId("conflict-panel");
  await expect(panel.getByTestId("read-only-note")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Resolve" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  expect(state.posts).toBe(0);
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
