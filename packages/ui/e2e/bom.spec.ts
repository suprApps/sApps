// TASK-UI-021: BOM list and tree in a real browser, against a mocked Hub API.
import { test, expect, type Page } from "@playwright/test";

test.use({ serviceWorkers: "block" });

const TOKEN = "e2e-token-0123456789abcdefghijklmnopqrstuv";
const ID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

const leaf = (componentId: string, cost: number, extra: Record<string, unknown> = {}) => ({ nodeId: `${componentId}-n`, componentId, quantity: 1, unit: "ea", cost, unpriced: false, substituted: false, children: [], ...extra });
const BOMS = {
  Manufacturer: { name: "Chair", variant: "Standard", totalCost: 120, portionCost: null, labourMinutes: null, tree: { ...leaf("CHAIR", 120), children: [{ ...leaf("FRAME", 100), children: [leaf("LEG", 100, { quantity: 4 })] }, leaf("SEAT", 20)] } },
  Eatery: { name: "Tomato soup", variant: "Recipe", totalCost: 120, portionCost: 30, labourMinutes: null, tree: { ...leaf("SOUP", 120, { portionCount: 4 }), children: [leaf("STOCK", 50), leaf("TOMATO", 70)] } },
  Workshop: { name: "Oil change", variant: "JobCard", totalCost: 80, portionCost: null, labourMinutes: 40, tree: { ...leaf("SERVICE", 80, { labourMinutes: 30 }), children: [leaf("OIL", 80, { labourMinutes: 10 })] } },
} as const;

async function hub(page: Page, vertical: keyof typeof BOMS | "Reseller") {
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ status: 200, json: body });
    if (url.pathname === "/api/hub") return json({ name: "Test Hub", vertical, status: "active", networkMode: "online" });
    if (vertical === "Reseller") return route.fulfill({ status: 403, json: { code: "MODULE_NOT_ENABLED" } });
    const b = BOMS[vertical];
    if (url.pathname === "/api/bom") return json({ boms: [{ bomId: ID, name: b.name, variant: b.variant, version: 1, createdAt: "2026-11-01T00:00:00.000Z", nodeCount: 4 }] });
    if (url.pathname === `/api/bom/${ID}`) return json({ bom: { bomId: ID, version: 1, createdAt: "2026-11-01T00:00:00.000Z", unpricedComponents: [], ...b } });
    return route.fulfill({ status: 404, json: { code: "NOT_FOUND" } });
  });
}
const open = (page: Page, path: string) => page.goto(`${path}#token=${TOKEN}`);

test("Eatery Hub: 'Recipe' label and portion cost, not the raw total cost", async ({ page }) => {
  await hub(page, "Eatery");
  await open(page, "/hub");
  await page.getByRole("link", { name: "Bills of materials" }).click();
  await page.getByRole("link", { name: "Tomato soup" }).click();
  await expect(page.getByTestId("variant-label")).toHaveText("Recipe");
  await expect(page.getByTestId("portion-cost")).toHaveText("R 30.00");
  await expect(page.getByTestId("total-cost")).toHaveCount(0);
  await expect(page.getByTestId("bom-tree")).not.toContainText("R 120.00");
});

test("Workshop Hub: 'Job Card' label and labour minutes", async ({ page }) => {
  await hub(page, "Workshop");
  await open(page, `/hub/bom/${ID}`);
  await expect(page.getByTestId("variant-label")).toHaveText("Job Card");
  await expect(page.getByTestId("labour-minutes")).toHaveText("40 min");
});

test("Reseller Hub: the BOM route is not available", async ({ page }) => {
  await hub(page, "Reseller");
  await open(page, "/hub/bom");
  await expect(page.getByRole("heading", { name: "Not available" })).toBeVisible();
  await expect(page.getByTestId("error-message")).toContainText("Bills of materials is not available");
});

test("Manufacturer Hub: the tree opens and closes with the keyboard (Tab, then Enter)", async ({ page }) => {
  await hub(page, "Manufacturer");
  await open(page, `/hub/bom/${ID}`);
  await expect(page.getByTestId("total-cost")).toHaveText("R 120.00");
  const frame = page.locator('details[data-component="FRAME"]');
  await expect(frame).not.toHaveAttribute("open", "");
  await expect(page.locator('[data-component="LEG"]')).toBeHidden();

  const summary = frame.locator("summary");
  await page.locator('details[data-component="CHAIR"] > summary').focus();
  await page.keyboard.press("Tab");
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(frame).toHaveAttribute("open", "");
  await expect(page.locator('[data-component="LEG"]')).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(frame).not.toHaveAttribute("open", "");
});
