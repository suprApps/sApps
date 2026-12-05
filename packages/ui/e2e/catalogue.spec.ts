// TASK-UI-032: the public catalogue in a real browser, against a mocked public API.
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

test.use({ serviceWorkers: "block" });

const HUB = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const items = [
  { itemId: "aaaaaaaa-1111-4111-8111-111111111111", name: "Maize, 50 kg", description: "Yellow maize", category: "Grain", priceMinor: 45_000, currency: "ZAR", available: true },
  { itemId: "bbbbbbbb-2222-4222-8222-222222222222", name: "Sorghum, 25 kg", description: "", category: "Grain", priceMinor: 30_000, currency: "ZAR", available: false },
  { itemId: "cccccccc-3333-4333-8333-333333333333", name: "Free-range eggs", description: "Tray of 30", category: "Eggs", priceMinor: 8_500, currency: "ZAR", available: true },
];

async function publicSide(page: Page, opts: { status?: number } = {}) {
  const seen = { api: [] as string[], searches: [] as string[] };
  await page.route("**/api/**", (route) => {
    seen.api.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 404, json: { code: "NOT_FOUND" } });
  });
  await page.route(`**/public/v1/hubs/${HUB}/catalogue**`, (route) => {
    const url = new URL(route.request().url());
    seen.searches.push(url.search);
    if (opts.status) return route.fulfill({ status: opts.status, json: { code: "NOT_FOUND" } });
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const category = url.searchParams.get("category");
    const found = items.filter((i) => (!category || i.category === category) && `${i.name} ${i.description} ${i.category}`.toLowerCase().includes(q));
    return route.fulfill({ status: 200, json: { hub: { name: "Green Farm" }, categories: ["Eggs", "Grain"], total: found.length, items: found } });
  });
  return seen;
}

test("search by word and by category; the address keeps the search; no owner API", async ({ page }) => {
  const seen = await publicSide(page);
  await page.goto(`/catalogue/${HUB}`);
  await expect(page.getByRole("heading", { name: "Green Farm" })).toBeVisible();
  await expect(page.getByTestId("result-count")).toHaveText("3 items");
  await expect(page.locator('[data-item="Sorghum, 25 kg"]').getByTestId("not-available")).toBeVisible();

  await page.getByRole("searchbox", { name: "Search" }).fill("maize");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page).toHaveURL(/q=maize/);
  await expect(page.getByTestId("catalogue-item")).toHaveCount(1);
  await expect(page.getByTestId("catalogue-item")).toContainText("R 450.00");

  await page.getByRole("searchbox", { name: "Search" }).fill("");
  await page.getByLabel("Category").selectOption("Eggs");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByTestId("catalogue-item")).toHaveText(/Free-range eggs/);

  await page.getByRole("searchbox", { name: "Search" }).fill("goat");
  await page.getByLabel("Category").selectOption("");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByTestId("result-count")).toHaveText("Nothing matches that search.");
  await page.getByRole("link", { name: "Show everything" }).click();
  await expect(page.getByTestId("catalogue-item")).toHaveCount(3);

  expect(seen.searches).toContain("?q=maize");
  expect(seen.api).toEqual([]);
  await expect(page.getByRole("navigation")).toHaveCount(0);
});

test("a closed catalogue says so in words", async ({ page }) => {
  await publicSide(page, { status: 404 });
  await page.goto(`/catalogue/${HUB}`);
  await expect(page.getByTestId("catalogue-unavailable")).toHaveText("This catalogue is not open right now.");
});

test("accessibility: the catalogue page has no critical or serious axe violations", async ({ page }) => {
  test.setTimeout(90_000);
  await publicSide(page);
  await page.goto(`/catalogue/${HUB}`);
  await expect(page.getByRole("heading", { name: "Green Farm" })).toBeVisible();
  const bad = (await new AxeBuilder({ page }).analyze()).violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(bad.map((v) => v.id)).toEqual([]);
});
