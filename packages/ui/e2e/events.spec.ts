// TASK-UI-003: the Hub's live events reach the shell in a real browser (mocked Hub API).
import { test, expect, type Page } from "@playwright/test";

test.use({ serviceWorkers: "block" });

const TOKEN = "e2e-token-0123456789abcdefghijklmnopqrstuv";
const sse = (...events: unknown[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

async function hub(page: Page, stream: string) {
  const seen: string[] = [];
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    seen.push(url.pathname);
    if (route.request().headers()["authorization"] !== `Bearer ${TOKEN}`) return route.fulfill({ status: 401, json: { code: "UNAUTHORIZED" } });
    if (url.pathname === "/api/hub") return route.fulfill({ status: 200, json: { name: "Green Farm", vertical: "Farm", status: "active", networkMode: "online" } });
    if (url.pathname === "/api/events") return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: stream });
    return route.fulfill({ status: 404, json: { code: "NOT_FOUND" } });
  });
  return seen;
}

test("a network event from the Hub shows the offline banner; the queue count follows the queue event", async ({ page }) => {
  const seen = await hub(page, sse(
    { type: "snapshot", networkMode: "online", status: "active", queued: 0 },
    { type: "network", mode: "island" },
    { type: "queue", queued: 3 },
  ));
  await page.goto(`/hub#token=${TOKEN}`);
  await expect(page.getByTestId("offline-banner")).toBeVisible();
  await expect(page.getByTestId("queue-counter")).toContainText("3");
  expect(seen).toContain("/api/events");
});

test("a Hub status event (suspended) shows the suspension banner without a reload", async ({ page }) => {
  await hub(page, sse({ type: "snapshot", networkMode: "online", status: "active", queued: 0 }, { type: "hubStatus", status: "suspended" }));
  await page.goto(`/hub#token=${TOKEN}`);
  await expect(page.getByTestId("suspended-banner")).toBeVisible();
});
