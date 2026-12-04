// TASK-UI-011 / UI-010 / UI-040 end to end, in a real browser against the built app.
import { test, expect, type Page } from "@playwright/test";

type Hooks = {
  [k in "currentVertical" | "hubName" | "hubStatus" | "networkMode" | "queuedCount"]: { set(v: unknown): void };
} & { agentChat: { setPort(p: unknown): void } };

async function setStore(page: Page, name: keyof Omit<Hooks, "agentChat">, value: unknown) {
  await page.evaluate(([n, v]) => (globalThis as unknown as { __sapps: Hooks }).__sapps[n as "hubStatus"].set(v), [name, value] as const);
}

test.beforeEach(async ({ page }) => {
  await page.goto("/hub");
  await page.waitForFunction(() => "__sapps" in globalThis);
  await setStore(page, "hubStatus", "active");
  await setStore(page, "networkMode", "online");
});

test("island shows the offline banner; online hides it", async ({ page }) => {
  await setStore(page, "networkMode", "island");
  await expect(page.getByTestId("offline-banner")).toBeVisible();
  await setStore(page, "networkMode", "online");
  await expect(page.getByTestId("offline-banner")).toBeHidden();
});

test("suspended: banner visible and the agent's input and Send are disabled", async ({ page }) => {
  await page.evaluate(() => (globalThis as unknown as { __sapps: Hooks }).__sapps.agentChat.setPort({ chat: async () => ({ code: "OK", content: "hi" }) }));
  await page.getByRole("link", { name: "Agent" }).click();
  await setStore(page, "hubStatus", "suspended");
  await expect(page.getByTestId("suspended-banner")).toBeVisible();
  await expect(page.getByLabel("Message to the agent")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
});

test("Manufacturer shows Bills of materials; Reseller does not", async ({ page }) => {
  await setStore(page, "currentVertical", "Manufacturer");
  await expect(page.getByRole("link", { name: "Bills of materials" })).toBeVisible();
  await setStore(page, "currentVertical", "Reseller");
  await expect(page.getByRole("link", { name: "Bills of materials" })).toHaveCount(0);
});

test("agent panel: island disables it; online enables it with the earlier messages", async ({ page }) => {
  await page.evaluate(() => (globalThis as unknown as { __sapps: Hooks }).__sapps.agentChat.setPort({ chat: async () => ({ code: "OK", content: "You have 12 kg of steel." }) }));
  await page.getByRole("link", { name: "Agent" }).click();
  await page.getByLabel("Message to the agent").fill("How much steel?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("You have 12 kg of steel.")).toBeVisible();

  await setStore(page, "networkMode", "island");
  await expect(page.getByText("Agent unavailable — Hub is offline")).toBeVisible();
  await expect(page.getByLabel("Message to the agent")).toBeDisabled();

  await setStore(page, "networkMode", "online");
  await expect(page.getByLabel("Message to the agent")).toBeEnabled();
  await expect(page.getByText("How much steel?")).toBeVisible();
  await expect(page.getByText("You have 12 kg of steel.")).toBeVisible();
});
