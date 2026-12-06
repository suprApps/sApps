// EatOut reservations in a real browser: a guest books a table; the owner confirms it.
import { test, expect, type Page } from "@playwright/test";

test.use({ serviceWorkers: "block" });

const HUB = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const TOKEN = "e2e-token-0123456789abcdefghijklmnopqrstuv";
const STATUS_TOKEN = "fake-status-token-for-tests";
const RES_ID = "aaaaaaaa-1111-4111-8111-111111111111";

async function guestSide(page: Page) {
  const seen = { api: [] as string[], bookings: [] as unknown[] };
  let state = "waiting";
  await page.route("**/api/**", (route) => {
    seen.api.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 404, json: { code: "NOT_FOUND" } });
  });
  await page.route(/\/public\/v1\/hubs\//, async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname.replace(`/public/v1/hubs/${HUB}`, "");
    if (p === "/menu") return route.fulfill({ json: { hub: { name: "Cafe Rosa" }, items: [] } });
    if (p === "/reservations/availability") {
      const n = Number(url.searchParams.get("partySize"));
      return route.fulfill({ json: { availability: { date: url.searchParams.get("date"), open: true, partySize: n, maxParty: 6, slots: [
        { time: "18:00", seatsLeft: 0, fits: false }, { time: "19:00", seatsLeft: 4, fits: n <= 4 }, { time: "20:00", seatsLeft: 10, fits: true },
      ] } } });
    }
    if (p === "/reservations" && route.request().method() === "POST") {
      const body = route.request().postDataJSON();
      seen.bookings.push(body);
      return route.fulfill({ status: 201, json: { reservation: { reference: "RS-7K2Q9M", statusToken: STATUS_TOKEN, date: body.date, time: body.time, partySize: body.partySize, createdAt: "2026-12-11T08:00:00.000Z" } } });
    }
    if (p === `/reservations/status/${STATUS_TOKEN}`) {
      return route.fulfill({ json: { status: { reference: "RS-7K2Q9M", state, reason: null, decidedAt: state === "waiting" ? null : "x", date: "2026-12-12", time: "19:00", partySize: 4 } } });
    }
    return route.fulfill({ status: 404, json: { code: "NOT_FOUND" } });
  });
  return { seen, accept: () => { state = "accepted"; } };
}

test("a guest finds times, a full slot cannot be picked, books, and sees the restaurant confirm", async ({ page }) => {
  test.setTimeout(90_000);
  const { seen, accept } = await guestSide(page);
  await page.clock.install();
  await page.goto(`/eatout/${HUB}`);
  await page.getByTestId("book-link").click();
  await expect(page.getByRole("heading", { name: "Book a table at Cafe Rosa" })).toBeVisible();
  await page.getByLabel("Day").fill("2026-12-12");
  await page.getByLabel("People").fill("4");
  await page.getByRole("button", { name: "Find times" }).click();
  await expect(page.locator('[data-slot="18:00"]')).toContainText("(full)");
  await expect(page.locator('[data-slot="18:00"] input')).toBeDisabled();

  await page.locator('[data-slot="19:00"]').click();
  await page.getByLabel("Your name").fill("Ayanda");
  await page.getByLabel("Phone number").fill("082 555 0101");
  await page.getByRole("button", { name: "Book table" }).click();

  await expect(page.getByTestId("booking-reference")).toHaveText("RS-7K2Q9M");
  await expect(page.getByTestId("reservation-status")).toHaveAttribute("data-state", "waiting");
  expect(seen.bookings).toEqual([{ date: "2026-12-12", time: "19:00", partySize: 4, guestName: "Ayanda", guestPhone: "082 555 0101" }]);
  accept();
  await page.clock.runFor(16_000);
  await expect(page.getByTestId("reservation-status")).toContainText("Confirmed.");
  expect(await page.getByTestId("reservation-link").getAttribute("href")).toBe(`/eatout/${HUB}/reservation#${STATUS_TOKEN}`);
  expect(seen.api).toEqual([]); // no owner API, no Hub token
});

test("owner: confirms a waiting booking and saves booking times", async ({ page }) => {
  let state = "waiting";
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const json = (b: unknown, s = 200) => route.fulfill({ status: s, json: b });
    if (route.request().headers()["authorization"] !== `Bearer ${TOKEN}`) return json({ code: "UNAUTHORIZED" }, 401);
    if (url.pathname === "/api/hub") return json({ name: "Cafe Rosa", vertical: "Eatery", status: "active", networkMode: "online" });
    if (url.pathname === "/api/reservations/settings" && method === "GET") return json({ settings: null });
    if (url.pathname === "/api/reservations/settings" && method === "PUT") {
      const body = route.request().postDataJSON();
      writes.push({ method, path: url.pathname, body });
      return json({ settings: body });
    }
    if (url.pathname === "/api/reservations") return json({ reservations: [{
      reservationId: RES_ID, reference: "RS-7K2Q9M", date: "2026-12-12", time: "19:00", partySize: 4, guestName: "Ayanda", guestPhone: "0825550101",
      note: null, state, declineReason: null, createdAt: "x", decidedAt: state === "waiting" ? null : "x",
    }] });
    if (url.pathname === `/api/reservations/${RES_ID}/accept`) {
      writes.push({ method, path: url.pathname, body: null });
      state = "accepted";
      return json({ reservation: { reservationId: RES_ID, reference: "RS-7K2Q9M", date: "2026-12-12", time: "19:00", partySize: 4, guestName: "Ayanda", guestPhone: "0825550101", note: null, state, declineReason: null, createdAt: "x", decidedAt: "x" } });
    }
    return json({ code: "NOT_FOUND" }, 404);
  });
  await page.goto(`/hub/reservations?date=2026-12-12#token=${TOKEN}`);
  await expect(page.getByTestId("reservations-off")).toBeVisible();
  await page.getByRole("button", { name: "Confirm RS-7K2Q9M" }).click();
  await expect(page.getByTestId("reservation-message")).toContainText("confirmed");
  await expect(page.getByTestId("reservation-row")).toHaveAttribute("data-state", "accepted");

  await page.locator('[data-weekday="6"] input[type="checkbox"]').check();
  await page.getByRole("button", { name: "Save booking times" }).click();
  await expect(page.getByTestId("settings-message")).toContainText("Saved");
  const saved = writes.find((w) => w.method === "PUT")!.body as { hours: unknown[] };
  expect(saved.hours).toEqual([{ weekday: 6, opens: "18:00", closes: "22:00" }]);
});
