// TASK-UI-024: the custody timeline in a real browser, against a mocked Hub API.
import { test, expect, type Page } from "@playwright/test";

test.use({ serviceWorkers: "block" });

const TOKEN = "e2e-token-0123456789abcdefghijklmnopqrstuv";
const GAP = "aaaaaaaa-1111-4111-8111-111111111111";
const FULL = "bbbbbbbb-2222-4222-8222-222222222222";
const FARM = { did: "did:key:z6MkFarmAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", name: "Green Farm" };
const MILL = { did: "did:key:z6MkMillBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", name: null };

const event = (n: number, eventKind: string, inChain = true) => ({
  kind: "event", sequenceNumber: n, eventKind, reportedBy: n === 1 ? FARM : MILL, goingTo: MILL, location: null, occurredAt: `2026-11-0${n}T08:00:00.000Z`, inChain,
});
const summary = (shipmentId: string, gap: boolean) => ({
  shipmentId, eventCount: gap ? 2 : 3, pendingCount: gap ? 1 : 0, latestKind: gap ? "in_transit" : "received", latestAt: "2026-11-03T08:00:00.000Z",
  dispatchedAt: "2026-11-01T08:00:00.000Z", waitingFor: gap ? 3 : null, sync: gap ? "pending" : "synced",
});

async function hub(page: Page, vertical = "Farm") {
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (route.request().headers()["authorization"] !== `Bearer ${TOKEN}`) return json({ code: "UNAUTHORIZED" }, 401);
    if (url.pathname === "/api/hub") return json({ name: "Green Farm", vertical, status: "active", networkMode: "online" });
    if (vertical === "Eatery") return json({ code: "MODULE_NOT_ENABLED" }, 403);
    if (url.pathname === "/api/supply-chain/shipments") return json({ shipments: [summary(GAP, true), summary(FULL, false)] });
    if (url.pathname === `/api/supply-chain/shipments/${GAP}`) {
      return json({ timeline: { shipmentId: GAP, eventCount: 2, pendingCount: 1, sync: "pending", steps: [event(1, "dispatched"), event(2, "in_transit"), { kind: "gap", from: 3, to: 3 }, event(4, "received", false)] } });
    }
    if (url.pathname === `/api/supply-chain/shipments/${FULL}`) {
      return json({ timeline: { shipmentId: FULL, eventCount: 3, pendingCount: 0, sync: "synced", steps: [event(1, "dispatched"), event(2, "in_transit"), event(3, "received")] } });
    }
    return json({ code: "NOT_FOUND" }, 404);
  });
}
const open = (page: Page, path: string) => page.goto(`${path}#token=${TOKEN}`);

test("a chain with a sequence gap: the placeholder sits between #2 and #4", async ({ page }) => {
  await hub(page);
  await open(page, "/hub/supply-chain");
  await page.getByRole("link", { name: GAP.slice(0, 8) }).click();
  const timeline = page.getByTestId("custody-timeline");
  await expect(timeline).toBeVisible();
  const steps = timeline.locator(":scope > li");
  await expect(steps).toHaveCount(4);
  await expect(steps.nth(0)).toContainText("#1 Dispatched");
  await expect(steps.nth(0)).toContainText("Green Farm");
  await expect(steps.nth(1)).toContainText("#2 In transit");
  await expect(steps.nth(2)).toHaveAttribute("data-testid", "custody-gap");
  await expect(steps.nth(2)).toHaveText(/Waiting for event #3/);
  await expect(steps.nth(3)).toContainText("#4 Received");
  await expect(steps.nth(3)).toContainText("Arrived early");
  await expect(page.locator('main [data-sync="pending"]')).toHaveText(/Pending/);
});

test("a complete chain: no placeholder, synced", async ({ page }) => {
  await hub(page);
  await open(page, `/hub/supply-chain/${FULL}`);
  await expect(page.getByTestId("custody-event")).toHaveCount(3);
  await expect(page.getByTestId("custody-gap")).toHaveCount(0);
  await expect(page.locator('main [data-sync="synced"]')).toHaveText(/Synced/);
});

test("an Eatery Hub: the supply-chain routes are not available", async ({ page }) => {
  await hub(page, "Eatery");
  await open(page, "/hub/supply-chain");
  await expect(page.getByRole("heading", { name: "Not available" })).toBeVisible();
  await open(page, `/hub/supply-chain/${GAP}`);
  await expect(page.getByRole("heading", { name: "Not available" })).toBeVisible();
  await expect(page.getByTestId("custody-timeline")).toHaveCount(0);
});
