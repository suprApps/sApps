// TASK-UI-030: the consumer shell in a real browser. No Hub token, no Hub start-up, no operator nav.
import { test, expect } from "@playwright/test";

test.use({ serviceWorkers: "block" });

test("a consumer page shows the consumer shell, no operator nav, and calls no Hub API", async ({ page }) => {
  const api: string[] = [];
  await page.route("**/api/**", (route) => {
    api.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 404, json: { code: "NOT_FOUND" } });
  });
  // Even with a token in the address, the consumer side must not plug a Hub in.
  await page.goto("/eatout#token=e2e-token-0123456789abcdefghijklmnopqrstuv");
  await expect(page.getByTestId("consumer-shell")).toBeVisible();
  await expect(page.getByRole("heading", { name: "EatOut" })).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0);
  await expect(page.getByTestId("offline-banner")).toHaveCount(0);
  await page.waitForTimeout(1_500); // long enough for a Hub event stream or status poll to start
  expect(api).toEqual([]);
  expect(await page.evaluate(() => sessionStorage.getItem("sapps.hubToken"))).toBeNull();
});

test("an unknown consumer address gets a plain not-found page with no link to the Hub", async ({ page }) => {
  await page.goto("/eatout/nowhere/at/all");
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Hub/ })).toHaveCount(0);
});
