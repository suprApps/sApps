// TASK-UI-023: sales orders, leases and invoice amendments in a real browser, against a mocked Hub API.
import { test, expect, type Page } from "@playwright/test";

test.use({ serviceWorkers: "block" });

const TOKEN = "e2e-token-0123456789abcdefghijklmnopqrstuv";
const ORDER = "aaaaaaaa-1111-4111-8111-111111111111";
const LEASE = "bbbbbbbb-2222-4222-8222-222222222222";
const INVOICE = "cccccccc-3333-4333-8333-333333333333";
const LINE = "dddddddd-4444-4444-8444-444444444444";

const base = { customerDid: null, currency: "ZAR", lineCount: 1, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" };
const order = { ...base, orderId: ORDER, customerRef: "Cafe Rosa", variant: "Standard", status: "dispatched", totalMinor: 120_000, lease: null };
const lease = { ...base, orderId: LEASE, customerRef: "Tenant 4B", variant: "Lease", status: "confirmed", totalMinor: 10_200_000, lease: { leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: 850_000 } };
const invoiceSummary = { invoiceId: INVOICE, invoiceNumber: "SI-001", status: "issued", totalMinor: 88_000, issuedAt: "2026-11-04T00:00:00.000Z", dueAt: null, amendmentCount: 2 };
const amendment = (n: number, field: string, oldValue: number, newValue: number, reason: string, amendedBy: string) => ({
  amendmentId: `eeeeeeee-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${String(n).repeat(12)}`, invoiceLineId: LINE, sku: "CHAIR", field, oldValue, newValue, reason, amendedBy, amendedAt: `2026-11-0${4 + n}T00:00:00.000Z`,
});

const BUYER = "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";
const dispute = {
  disputeId: "ffffffff-5555-4555-8555-555555555555", buyerDid: BUYER, buyerName: "Green Farm", poId: "99999999-6666-4666-8666-666666666666",
  currency: "ZAR", invoiceNumber: "INV-7", sku: "SEED", field: "price", poValue: 2_500, grnValue: 2_500, invoiceValue: 2_600,
  disputedAt: "2026-12-07T09:00:00.000Z", receivedAt: "2026-12-07T09:00:05.000Z",
};

async function hub(page: Page, vertical: string, opts: { disputes?: unknown[] } = {}) {
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (route.request().headers()["authorization"] !== `Bearer ${TOKEN}`) return json({ code: "UNAUTHORIZED" }, 401);
    if (url.pathname === "/api/hub") return json({ name: "Test Hub", vertical, status: "active", networkMode: "online" });
    if (url.pathname === "/api/o2c/disputes") return json({ disputes: opts.disputes ?? [] });
    if (url.pathname === "/api/o2c/orders") return json({ orders: vertical === "RealEstate" ? [lease] : [order] });
    if (url.pathname === `/api/o2c/orders/${ORDER}`) {
      return json({ order: { ...order, lines: [{ lineId: LINE, sku: "CHAIR", description: "Chair", quantity: 10, unitPriceMinor: 12_000, lineTotalMinor: 120_000, dispatched: 10 }], dispatches: [], invoices: [invoiceSummary] } });
    }
    if (url.pathname === `/api/o2c/orders/${LEASE}`) return json({ order: { ...lease, lines: [{ lineId: LINE, sku: "UNIT-4B", description: "Flat 4B", quantity: 12, unitPriceMinor: 850_000, lineTotalMinor: 10_200_000, dispatched: 0 }], dispatches: [], invoices: [] } });
    if (url.pathname === `/api/o2c/invoices/${INVOICE}`) {
      return json({ invoice: {
        ...invoiceSummary, orderId: ORDER, orderVariant: "Standard", customerRef: "Cafe Rosa", currency: "ZAR",
        lines: [{ invoiceLineId: LINE, sku: "CHAIR", description: "Chair", quantity: 8, unitPriceMinor: 11_000, lineTotalMinor: 88_000 }],
        amendments: [amendment(1, "price", 12_000, 11_000, "Loyalty discount", "Thandi"), amendment(2, "quantity", 10, 8, "Two chairs returned", "Sipho")],
      } });
    }
    return json({ code: "NOT_FOUND" }, 404);
  });
}
const open = (page: Page, path: string) => page.goto(`${path}#token=${TOKEN}`);

test("Real Estate Hub: the list is Leases with lease columns; the detail has no line items", async ({ page }) => {
  await hub(page, "RealEstate");
  await open(page, "/hub/o2c");
  await expect(page.getByRole("heading", { name: "Leases" })).toBeVisible();
  const headers = page.getByTestId("sales-table").getByRole("columnheader");
  await expect(headers).toHaveText(["Lease", "Tenant", "Lease Start", "Lease End", "Monthly Rent", "Status"]);
  await expect(page.getByTestId("sales-row")).toContainText("R 8 500.00");
  await page.getByRole("link", { name: LEASE.slice(0, 8) }).click();
  await expect(page.getByTestId("order-fields")).toContainText("Monthly Rent");
  await expect(page.getByTestId("order-fields")).toContainText("2027-12-31");
  await expect(page.getByTestId("order-lines")).toHaveCount(0);
});

test("Manufacturer Hub: standard columns, order lines, and no lease columns", async ({ page }) => {
  await hub(page, "Manufacturer");
  await open(page, "/hub/o2c");
  await expect(page.getByRole("heading", { name: "Sales orders" })).toBeVisible();
  await expect(page.getByTestId("sales-table").getByRole("columnheader")).toHaveText(["Order", "Customer", "Lines", "Value", "Created", "Status"]);
  await expect(page.getByTestId("sales-table")).not.toContainText("Monthly Rent");
  await page.getByRole("link", { name: ORDER.slice(0, 8) }).click();
  await expect(page.getByTestId("order-lines")).toContainText("CHAIR");
  await expect(page.getByTestId("order-invoices")).toContainText("changed 2 times");
});

test("an invoice with amendments: the history panel shows every record", async ({ page }) => {
  await hub(page, "Manufacturer");
  await open(page, `/hub/o2c/${ORDER}`);
  await page.getByRole("link", { name: "SI-001" }).click();
  const panel = page.getByTestId("amendment-history");
  await expect(panel).toBeVisible();
  const rows = panel.getByTestId("amendment-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("Unit price");
  await expect(rows.nth(0)).toContainText("R 120.00");
  await expect(rows.nth(0)).toContainText("R 110.00");
  await expect(rows.nth(0)).toContainText("Loyalty discount");
  await expect(rows.nth(0)).toContainText("Thandi");
  await expect(rows.nth(1)).toContainText("Two chairs returned");
  await expect(rows.nth(1)).toContainText("Sipho");
  await expect(page.getByTestId("invoice-total")).toHaveText("R 880.00");
});

test("a customer's dispute shows on the sales page with the three figures; none, no panel", async ({ page }) => {
  test.setTimeout(90_000);
  await hub(page, "Manufacturer", { disputes: [dispute] });
  await open(page, "/hub/o2c");
  const panel = page.getByTestId("inbound-disputes");
  await expect(panel).toContainText("Disputed by customers (1)");
  const row = panel.getByTestId("dispute-row");
  await expect(row).toContainText("Green Farm");
  await expect(row).toContainText("INV-7");
  await expect(row).toContainText("Unit price");
  await expect(row).toContainText("R 25.00");
  await expect(row).toContainText("R 26.00");
  const AxeBuilder = (await import("@axe-core/playwright")).default;
  const bad = (await new AxeBuilder({ page }).analyze()).violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(bad.map((v) => v.id)).toEqual([]);

  await page.unrouteAll();
  await hub(page, "Manufacturer");
  await page.goto("about:blank"); // same URL with only a new #fragment would not reload the page
  await open(page, "/hub/o2c");
  await expect(page.getByTestId("sales-table")).toBeVisible();
  await expect(page.getByTestId("inbound-disputes")).toHaveCount(0);
});
