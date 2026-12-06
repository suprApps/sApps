// EatOut reservations with seat limits: the pure rules, then the stored flow.
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { reservations } from "../src/db/schema.js";
import {
  slotTimes, weekdayOf, localNow, availabilityFor, checkRequest, reservationReference,
  saveReservationSettings, getReservationSettings, reservationAvailability, placeReservation, reservationStatus,
  listReservations, acceptReservation, declineReservation,
  ReservationSettingsInputSchema, ReservationRefused, ReservationNotFound, ReservationAlreadyDecided,
  type ReservationSettings,
} from "../src/reservations/index.js";
import { reservationsEnabled } from "../src/verticals/index.js";

const HUB = "cafe";
// Friday 2026-12-11, 10:00 in Johannesburg (UTC+2).
const NOW = new Date("2026-12-11T08:00:00.000Z");
const FRI = "2026-12-11";
const SAT = "2026-12-12";
const SUN = "2026-12-13";

const SETTINGS: ReservationSettings = {
  timeZone: "Africa/Johannesburg", slotMinutes: 60, seatsPerSlot: 10, maxParty: 6, daysAhead: 30, minNoticeMinutes: 120,
  hours: [{ weekday: 5, opens: "11:00", closes: "15:00" }, { weekday: 6, opens: "18:00", closes: "21:30" }],
};
const local = localNow(NOW, SETTINGS.timeZone);

describe("pure rules", () => {
  it("slots fit inside the range; weekdays are 0 = Sunday", () => {
    expect(slotTimes({ opens: "18:00", closes: "21:30" }, 60)).toEqual(["18:00", "19:00", "20:00"]);
    expect(slotTimes({ opens: "11:00", closes: "11:45" }, 30)).toEqual(["11:00"]);
    expect([weekdayOf(FRI), weekdayOf(SAT), weekdayOf(SUN)]).toEqual([5, 6, 0]);
  });

  it("local time comes from the zone, across midnight too", () => {
    expect(local).toEqual({ date: FRI, minute: 600 });
    expect(localNow(new Date("2026-12-11T23:30:00.000Z"), "Africa/Johannesburg")).toEqual({ date: SAT, minute: 90 });
  });

  it("today: slots inside the notice are left out; closed days, the past and too far ahead are closed", () => {
    expect(availabilityFor(SETTINGS, FRI, 2, new Map(), local).slots.map((s) => s.time)).toEqual(["12:00", "13:00", "14:00"]);
    expect(availabilityFor(SETTINGS, SAT, 2, new Map(), local).slots.map((s) => s.time)).toEqual(["18:00", "19:00", "20:00"]);
    expect(availabilityFor(SETTINGS, SUN, 2, new Map(), local).open).toBe(false);
    expect(availabilityFor(SETTINGS, "2026-12-10", 2, new Map(), local).open).toBe(false);
    expect(availabilityFor(SETTINGS, "2027-02-05", 2, new Map(), local).open).toBe(false);
    expect(availabilityFor({ ...SETTINGS, minNoticeMinutes: 600 }, FRI, 2, new Map(), local).open).toBe(false);
  });

  it("seats held count; a party fits only within the seats left and the party limit", () => {
    const a = availabilityFor(SETTINGS, SAT, 4, new Map([["19:00", 7], ["20:00", 10]]), local);
    expect(a.slots).toEqual([
      { time: "18:00", seatsLeft: 10, fits: true },
      { time: "19:00", seatsLeft: 3, fits: false },
      { time: "20:00", seatsLeft: 0, fits: false },
    ]);
    expect(availabilityFor(SETTINGS, SAT, 7, new Map(), local).slots.every((s) => !s.fits)).toBe(true);
  });

  it("checkRequest names each reason", () => {
    const req = (o: Partial<{ date: string; time: string; partySize: number }> = {}) => ({ date: SAT, time: "19:00", partySize: 2, ...o });
    expect(checkRequest(SETTINGS, req(), new Map(), local)).toBeNull();
    expect(checkRequest(null, req(), new Map(), local)).toMatch(/does not take reservations online/);
    expect(checkRequest(SETTINGS, req({ partySize: 7 }), new Map(), local)).toMatch(/up to 6 people/);
    expect(checkRequest(SETTINGS, req({ date: SUN }), new Map(), local)).toMatch(/for that day/);
    expect(checkRequest(SETTINGS, req({ time: "19:30" }), new Map(), local)).toMatch(/not one of the restaurant's reservation times/);
    expect(checkRequest(SETTINGS, req(), new Map([["19:00", 10]]), local)).toBe("that time is full");
    expect(checkRequest(SETTINGS, req({ partySize: 4 }), new Map([["19:00", 7]]), local)).toBe("only 3 seats are left at that time");
  });

  it("fuzz: the seats held at a slot never pass the slot's seats", () => {
    fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 6 }), { maxLength: 30 }), (parties) => {
      let held = 0;
      for (const p of parties) {
        if (checkRequest(SETTINGS, { date: SAT, time: "18:00", partySize: p }, new Map([["18:00", held]]), local) === null) held += p;
      }
      return held <= SETTINGS.seatsPerSlot;
    }));
  });

  it("references are readable and the alphabet has no look-alikes", () => {
    expect(reservationReference(() => 0)).toBe("RS-222222");
    expect(reservationReference((m) => m - 1)).toMatch(/^RS-[2-9A-HJKMNP-Z]{6}$/);
  });

  it("settings refuse a bad zone, a party above the slot, two ranges a day, a backwards or too short range", () => {
    const bad = (o: object) => ReservationSettingsInputSchema.safeParse({ ...SETTINGS, ...o }).success;
    expect(bad({})).toBe(true);
    expect(bad({ timeZone: "Mars/Olympus" })).toBe(false);
    expect(bad({ maxParty: 11 })).toBe(false);
    expect(bad({ hours: [{ weekday: 1, opens: "09:00", closes: "12:00" }, { weekday: 1, opens: "13:00", closes: "15:00" }] })).toBe(false);
    expect(bad({ hours: [{ weekday: 1, opens: "12:00", closes: "09:00" }] })).toBe(false);
    expect(bad({ hours: [{ weekday: 1, opens: "12:00", closes: "12:30" }] })).toBe(false);
    expect(bad({ hours: [{ weekday: 1, opens: "24:00", closes: "25:00" }] })).toBe(false);
  });

  it("only Eateries take reservations", () => {
    expect(reservationsEnabled("Eatery")).toBe(true);
    for (const v of ["Reseller", "Manufacturer", "Farm", "Workshop", "RealEstate"] as const) expect(reservationsEnabled(v)).toBe(false);
  });
});

function setup(withSettings = true) {
  const db = createErpDb(":memory:");
  runMigrations(db);
  if (withSettings) saveReservationSettings(db, HUB, SETTINGS, NOW);
  return db;
}
const guest = (o: object = {}) => ({ date: SAT, time: "19:00", partySize: 4, guestName: "Ayanda", guestPhone: "082 555 0101", ...o });

describe("stored flow", () => {
  it("settings round-trip and are replaced whole", () => {
    const db = setup();
    expect(getReservationSettings(db, HUB)).toEqual(SETTINGS);
    saveReservationSettings(db, HUB, { ...SETTINGS, hours: [{ weekday: 0, opens: "12:00", closes: "14:00" }] }, NOW);
    expect(getReservationSettings(db, HUB)?.hours).toEqual([{ weekday: 0, opens: "12:00", closes: "14:00" }]);
    expect(getReservationSettings(db, "other")).toBeNull();
  });

  it("a request holds seats at once; the last seats go to one guest; a decline frees them", () => {
    const db = setup();
    const a = placeReservation(db, HUB, guest({ partySize: 6 }), { now: NOW });
    expect(a).toMatchObject({ date: SAT, time: "19:00", partySize: 6 });
    expect(a.reference).toMatch(/^RS-/);
    expect(reservationAvailability(db, HUB, { date: SAT, partySize: 4 }, NOW).slots.find((s) => s.time === "19:00")).toEqual({ time: "19:00", seatsLeft: 4, fits: true });
    placeReservation(db, HUB, guest(), { now: NOW });
    expect(() => placeReservation(db, HUB, guest({ partySize: 1 }), { now: NOW })).toThrow("that time is full");

    const six = listReservations(db, HUB, { date: SAT }).find((r) => r.partySize === 6)!;
    declineReservation(db, HUB, six.reservationId, { reason: "Kitchen closed early" }, { now: NOW });
    expect(placeReservation(db, HUB, guest({ partySize: 6 }), { now: NOW }).partySize).toBe(6);
  });

  it("the guest's token shows waiting, then the decision; only its hash is stored", () => {
    const db = setup();
    const r = placeReservation(db, HUB, guest(), { now: NOW });
    expect(reservationStatus(db, r.statusToken)).toEqual({ reference: r.reference, state: "waiting", reason: null, decidedAt: null, date: SAT, time: "19:00", partySize: 4 });
    expect(JSON.stringify(db.select().from(reservations).all())).not.toContain(r.statusToken);
    const [view] = listReservations(db, HUB);
    acceptReservation(db, HUB, view!.reservationId, { now: NOW });
    expect(reservationStatus(db, r.statusToken)).toMatchObject({ state: "accepted", decidedAt: NOW.toISOString() });
    expect(reservationStatus(db, "x".repeat(32))).toBeNull();
    expect(reservationStatus(db, "short")).toBeNull();
  });

  it("decided once only; unknown ids and other Hubs' ids are not found", () => {
    const db = setup();
    placeReservation(db, HUB, guest(), { now: NOW });
    const id = listReservations(db, HUB)[0]!.reservationId;
    acceptReservation(db, HUB, id, { now: NOW });
    expect(() => declineReservation(db, HUB, id, {}, { now: NOW })).toThrow(ReservationAlreadyDecided);
    expect(() => acceptReservation(db, "other", id, { now: NOW })).toThrow(ReservationNotFound);
    expect(() => acceptReservation(db, HUB, randomUUID(), { now: NOW })).toThrow(ReservationNotFound);
    expect(() => acceptReservation(db, HUB, "not-a-uuid", { now: NOW })).toThrow(ReservationNotFound);
  });

  it("refuses a bad request with a reason a guest can read; a Hub with no settings takes none", () => {
    const db = setup();
    expect(() => placeReservation(db, HUB, guest({ guestPhone: "call me" }), { now: NOW })).toThrow(/phone number/);
    expect(() => placeReservation(db, HUB, guest({ extra: 1 }), { now: NOW })).toThrow(ReservationRefused);
    expect(() => placeReservation(db, HUB, guest({ time: "17:00" }), { now: NOW })).toThrow(/reservation times/);
    expect(() => placeReservation(setup(false), HUB, guest(), { now: NOW })).toThrow(/does not take reservations online/);
    expect(reservationAvailability(setup(false), HUB, { date: SAT, partySize: 2 }, NOW)).toEqual({ date: SAT, open: false, partySize: 2, maxParty: 0, slots: [] });
    expect(listReservations(db, HUB)).toEqual([]);
  });

  it("lists by date in time order, with the guest's contact for the owner", () => {
    const db = setup();
    placeReservation(db, HUB, guest({ time: "20:00", guestName: "Late" }), { now: NOW });
    placeReservation(db, HUB, guest({ time: "18:00", guestName: "Early", note: "Window seat" }), { now: NOW });
    expect(listReservations(db, HUB, { date: SAT }).map((r) => [r.time, r.guestName, r.note])).toEqual([["18:00", "Early", "Window seat"], ["20:00", "Late", null]]);
    expect(listReservations(db, HUB, { date: SUN })).toEqual([]);
  });
});
