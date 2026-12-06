// EatOut reservations, UI side: the settings form helpers, the public API checks, the owner nav.
import { describe, expect, it } from "vitest";
import { DEFAULT_FORM, formFrom, formProblem, settingsFrom } from "../src/lib/reservationForm.js";
import { getAvailability, getReservationStatus, reservationLink, submitReservation } from "../src/lib/consumer/publicApi.js";
import { navItemsFor } from "../src/lib/nav.js";

const HUB = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const TOKEN = "fake-status-token-for-tests";
const json = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("reservation settings form", () => {
  it("round-trips: only open days become hours", () => {
    const s = { ...settingsFrom(DEFAULT_FORM), hours: [{ weekday: 6, opens: "18:00", closes: "21:00" }] };
    const f = formFrom(s);
    expect(f.days.filter((d) => d.open).map((d) => d.weekday)).toEqual([6]);
    expect(settingsFrom(f)).toEqual(s);
    expect(formFrom(null).days.every((d) => !d.open)).toBe(true);
  });

  it("names the first problem in words", () => {
    expect(formProblem(DEFAULT_FORM)).toBeNull();
    expect(formProblem({ ...DEFAULT_FORM, slotMinutes: 5 })).toMatch(/15 to 240/);
    expect(formProblem({ ...DEFAULT_FORM, maxParty: 99 })).toMatch(/largest party/);
    const days = DEFAULT_FORM.days.map((d) => (d.weekday === 1 ? { ...d, open: true, opens: "22:00", closes: "18:00" } : d));
    expect(formProblem({ ...DEFAULT_FORM, days })).toBe("Monday: closing must be after opening.");
  });
});

describe("public reservation API", () => {
  const availability = { date: "2026-12-12", open: true, partySize: 2, maxParty: 6, slots: [{ time: "19:00", seatsLeft: 4, fits: true }] };

  it("checks answers strictly and refuses extra fields", async () => {
    expect(await getAvailability(HUB, "2026-12-12", 2, json({ availability }))).toEqual({ ok: true, data: availability });
    expect(await getAvailability(HUB, "2026-12-12", 2, json({ availability: { ...availability, guestName: "x" } }))).toEqual({ ok: false, why: "failed" });
    expect(await getAvailability("bad", "2026-12-12", 2)).toEqual({ ok: false, why: "closed" });
    expect(await getAvailability(HUB, "tomorrow", 2)).toEqual({ ok: false, why: "closed" });
  });

  it("a refused booking carries the Hub's reason; a full slot is refused, not failed", async () => {
    const r = await submitReservation(HUB, { date: "2026-12-12", time: "19:00", partySize: 2, guestName: "A", guestPhone: "0825550101" },
      json({ code: "RESERVATION_REFUSED", reason: "that time is full" }, 422));
    expect(r).toEqual({ ok: false, why: "refused", reason: "that time is full" });
  });

  it("status needs a well-formed token; the link keeps the token after #", async () => {
    const status = { reference: "RS-7K2Q9M", state: "accepted", reason: null, decidedAt: "x", date: "2026-12-12", time: "19:00", partySize: 2 };
    expect(await getReservationStatus(HUB, TOKEN, json({ status }))).toEqual({ ok: true, data: status });
    expect(await getReservationStatus(HUB, "no")).toEqual({ ok: false, why: "closed" });
    expect(reservationLink(HUB, TOKEN)).toBe(`/eatout/${HUB}/reservation#${TOKEN}`);
  });
});

describe("owner nav", () => {
  it("only an Eatery gets Reservations", () => {
    expect(navItemsFor("Eatery").map((i) => i.label)).toContain("Reservations");
    for (const v of ["Reseller", "Manufacturer", "Farm", "Workshop", "RealEstate"] as const) {
      expect(navItemsFor(v).map((i) => i.label)).not.toContain("Reservations");
    }
  });
});
