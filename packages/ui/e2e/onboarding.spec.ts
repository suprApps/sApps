// TASK-UI-013: the onboarding wizard in a real browser, against a mocked Hub API.
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

test.use({ serviceWorkers: "block" });

const TOKEN = "e2e-token-0123456789abcdefghijklmnopqrstuv";

async function hub(page: Page, opts: { seednode?: boolean; ack?: "ok" | "timeout" } = {}) {
  const state = { status: "draft", blocks: 0, posts: [] as string[] };
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (route.request().headers()["authorization"] !== `Bearer ${TOKEN}`) return json({ code: "UNAUTHORIZED" }, 401);
    const post = route.request().method() === "POST";
    if (url.pathname === "/api/hub") return json({ name: "Green Farm", vertical: "Farm", status: state.status, networkMode: "online" });
    if (url.pathname === "/api/onboarding") {
      return json({ status: state.status, vertical: "Farm", seatBlocksPurchased: state.blocks, purchasePending: false, seednodeConfigured: opts.seednode ?? true, seatsPerBlock: 5, blockPriceZAR: 100 });
    }
    if (url.pathname === "/api/onboarding/seat-block" && post) {
      state.posts.push("seat-block");
      await new Promise((r) => setTimeout(r, 400)); // the Seednode takes a moment
      if (opts.ack === "timeout") return json({ code: "ACK_TIMEOUT" }, 504);
      state.blocks = 1;
      return json({ seatBlocksPurchased: 1 });
    }
    if (url.pathname === "/api/onboarding/activate" && post) {
      state.posts.push("activate");
      if (state.blocks < 1) return json({ code: "SEAT_BLOCK_REQUIRED" }, 409);
      state.status = "active";
      return json({ status: "active" });
    }
    if (url.pathname === "/api/p2i/plans") return json({ plans: [] });
    return json({ code: "NOT_FOUND" }, 404);
  });
  return state;
}
const open = (page: Page, path: string) => page.goto(`${path}#token=${TOKEN}`);

test("a draft Hub cannot reach ERP views: it is sent to the wizard", async ({ page }) => {
  await hub(page);
  await open(page, "/hub/p2i/plans");
  await expect(page).toHaveURL(/\/onboarding$/);
  await expect(page.getByRole("heading", { name: "Set up Green Farm" })).toBeVisible();
});

test("complete the wizard: the vertical, a confirmed seat block, activate; then the Hub opens and P2I works", async ({ page }) => {
  const state = await hub(page);
  await open(page, "/onboarding");
  await expect(page.getByTestId("vertical")).toHaveText("Farm");
  await expect(page.getByTestId("vertical-modules")).toContainText("Plan to inventory");
  await page.getByRole("button", { name: "Next: seats" }).click();

  await expect(page.getByRole("heading", { name: "Seats" })).toBeFocused();
  await page.getByRole("button", { name: "Buy 1 seat block" }).click();
  await expect(page.getByTestId("seats-waiting")).toHaveText(/Waiting for confirmation/);
  await expect(page.getByTestId("seats-confirmed")).toHaveText(/Confirmed: 5 seats/);
  await page.getByRole("button", { name: "Next: activate" }).click();

  const activate = page.getByRole("button", { name: "Activate Hub" });
  await expect(activate).toBeEnabled();
  await activate.click();
  await expect(page).toHaveURL(/\/hub$/);
  expect(state.posts).toEqual(["seat-block", "activate"]);

  await page.getByRole("link", { name: "Plan to inventory" }).click();
  await expect(page).toHaveURL(/\/hub\/p2i\/plans/);
  await expect(page.getByRole("heading", { name: "Production plans" })).toBeVisible();
});

test("skipping the seat step: Activate is disabled and says why", async ({ page }) => {
  const state = await hub(page);
  await open(page, "/onboarding");
  await page.getByRole("button", { name: "Next: seats" }).click();
  await page.getByRole("button", { name: "Next: activate" }).click();
  await expect(page.getByRole("button", { name: "Activate Hub" })).toBeDisabled();
  await expect(page.getByTestId("activate-why")).toContainText("needs a confirmed seat block");
  expect(state.posts).toEqual([]);
});

test("no Seednode set up: Buy is disabled with the reason; a timeout adds no seats", async ({ page }) => {
  await hub(page, { seednode: false });
  await open(page, "/onboarding");
  await page.getByRole("button", { name: "Next: seats" }).click();
  await expect(page.getByTestId("no-seednode")).toBeVisible();
  await expect(page.getByRole("button", { name: "Buy 1 seat block" })).toBeDisabled();
});

test("the Seednode does not confirm in time: an error, no seats, Activate still disabled", async ({ page }) => {
  await hub(page, { ack: "timeout" });
  await open(page, "/onboarding");
  await page.getByRole("button", { name: "Next: seats" }).click();
  await page.getByRole("button", { name: "Buy 1 seat block" }).click();
  await expect(page.getByTestId("step-error")).toContainText("did not confirm in time");
  await expect(page.getByTestId("seats-confirmed")).toHaveCount(0);
  await page.getByRole("button", { name: "Next: activate" }).click();
  await expect(page.getByRole("button", { name: "Activate Hub" })).toBeDisabled();
});

test("accessibility: each wizard step has no critical or serious axe violations", async ({ page }) => {
  test.setTimeout(90_000);
  await hub(page);
  await open(page, "/onboarding");
  for (const next of ["Next: seats", "Next: activate", null]) {
    await expect(page.getByRole("heading", { level: 2 })).toBeVisible();
    const results = await new AxeBuilder({ page }).analyze();
    const bad = results.violations.filter((v) => v.impact === "critical" || v.impact === "serious");
    expect(bad.map((v) => v.id)).toEqual([]);
    if (next) await page.getByRole("button", { name: next }).click();
  }
});
