// TASK-UI-002: the offline shell and the offline action queue, in a real browser.
import { test, expect, type Page } from "@playwright/test";

type Queue = { enqueue(kind: string, payload: Record<string, unknown>): Promise<unknown>; list(): Promise<Array<{ kind: string; payload: unknown }>> };
const hooks = (page: Page) => page.waitForFunction(() => "__sapps" in globalThis);

/** Load once online and wait until the service worker controls the page and has precached the app. */
async function installed(page: Page) {
  await page.goto("/hub");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((resolve) => navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), { once: true }));
    }
  });
  await hooks(page);
}

test("offline: the app loads from the service worker within 1.5 s", async ({ page, context }) => {
  await installed(page);
  await context.setOffline(true);

  // A nested route, opened for the first time while offline: only the cached shell can answer.
  await page.goto("/hub/agent");
  await expect(page.getByRole("navigation", { name: "Hub sections" })).toBeVisible();
  await expect(page.getByLabel("Message to the agent")).toBeVisible();
  const loadMs = await page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
    return nav.loadEventEnd > 0 ? nav.loadEventEnd - nav.startTime : nav.domContentLoadedEventEnd - nav.startTime;
  });
  expect(loadMs).toBeLessThan(1_500);
  const servedBySw = await page.evaluate(() => navigator.serviceWorker.controller !== null);
  expect(servedBySw).toBe(true);
});

test("offline: a queued action is still in IndexedDB after a reload", async ({ page, context }) => {
  await installed(page);
  await context.setOffline(true);

  await page.evaluate(() => (globalThis as unknown as { __sapps: { offlineQueue: Queue } }).__sapps.offlineQueue.enqueue("draft_purchase_order", { sku: "STEEL", quantity: 3 }));
  await expect(page.getByTestId("queue-counter")).toHaveText("1 queued");

  await page.reload();
  await hooks(page);
  const queued = await page.evaluate(() => (globalThis as unknown as { __sapps: { offlineQueue: Queue } }).__sapps.offlineQueue.list());
  expect(queued.map((a) => [a.kind, a.payload])).toEqual([["draft_purchase_order", { sku: "STEEL", quantity: 3 }]]);
  await expect(page.getByTestId("queue-counter")).toHaveText("1 queued");
});

test("the web app manifest is served and installable fields are set", async ({ request }) => {
  const res = await request.get("/manifest.webmanifest");
  expect(res.ok()).toBe(true);
  const manifest = await res.json();
  expect(manifest).toMatchObject({ name: "sApps Hub", display: "standalone", start_url: "/hub" });
  expect(manifest.icons.length).toBeGreaterThan(0);
});
