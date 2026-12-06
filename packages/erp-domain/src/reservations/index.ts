/**
 * EatOut reservations with seat limits.
 *
 * The owner sets when reservations are taken (one opening range per weekday, in the Hub's time
 * zone), how long a slot is, how many seats each slot holds, the largest party, how far ahead and
 * how much notice. A guest asks for a date, a slot and a party size; the request counts against the
 * slot's seats at once (waiting or accepted), so two guests cannot both take the last seats. The
 * owner then accepts or declines it once; a declined request frees its seats.
 *
 * A reservation holds its start slot only. Dates and times are the Hub's local wall time
 * ("2026-12-12", "19:30"); the only clock reading is `now`, turned into local time with the zone.
 *
 * Pure rules: `slotTimes`, `localNow`, `availabilityFor`, `checkRequest`. The rest reads and writes
 * the Hub's own database. A guest gets a reference to read out and a secret status token; only the
 * token's SHA-256 is stored (as for guest orders).
 */
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sum } from "drizzle-orm";
import { z } from "zod";
import type { ErpDb } from "../db/client.js";
import { reservationHours, reservations, reservationSettings } from "../db/schema.js";
import { hashToken } from "../menu/index.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const hhmm = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, "a time like 18:30");
const isoDate = z.iso.date();

const validZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

export const ReservationSettingsInputSchema = z.strictObject({
  timeZone: z.string().min(1).max(64).refine(validZone, "an IANA time zone, e.g. Africa/Johannesburg"),
  slotMinutes: z.number().int().min(15).max(240),
  seatsPerSlot: z.number().int().min(1).max(500),
  maxParty: z.number().int().min(1).max(500),
  daysAhead: z.number().int().min(0).max(365),
  minNoticeMinutes: z.number().int().min(0).max(10_080),
  /** One range per weekday it opens; 0 = Sunday. A day left out is closed. */
  hours: z.array(z.strictObject({ weekday: z.number().int().min(0).max(6), opens: hhmm, closes: hhmm })).max(7),
}).superRefine((s, ctx) => {
  if (s.maxParty > s.seatsPerSlot) ctx.addIssue({ code: "custom", path: ["maxParty"], message: "the largest party cannot be more than the seats in a slot" });
  if (new Set(s.hours.map((h) => h.weekday)).size !== s.hours.length) ctx.addIssue({ code: "custom", path: ["hours"], message: "one range per weekday" });
  s.hours.forEach((h, i) => {
    if (h.opens >= h.closes) ctx.addIssue({ code: "custom", path: ["hours", i, "closes"], message: "closing must be after opening" });
    else if (minutes(h.closes) - minutes(h.opens) < s.slotMinutes) ctx.addIssue({ code: "custom", path: ["hours", i], message: "the range is shorter than one slot" });
  });
});
export type ReservationSettingsInput = z.input<typeof ReservationSettingsInputSchema>;
export type ReservationSettings = z.output<typeof ReservationSettingsInputSchema>;

export const ReservationRequestSchema = z.strictObject({
  date: isoDate,
  time: hhmm,
  partySize: z.number().int().min(1).max(500),
  guestName: z.string().trim().min(1).max(80),
  guestPhone: z.string().trim().regex(/^\+?[0-9 ()-]{6,20}$/, "a phone number of 6 to 20 digits"),
  note: z.string().trim().max(200).optional(),
});
export type ReservationRequest = z.input<typeof ReservationRequestSchema>;

export const AvailabilityQuerySchema = z.strictObject({ date: isoDate, partySize: z.number().int().min(1).max(500) });

export const ReservationDeclineSchema = z.strictObject({ reason: z.string().trim().max(200).optional() });

export type ReservationState = "waiting" | "accepted" | "declined";

export type Slot = { time: string; seatsLeft: number; fits: boolean };
export type Availability = {
  date: string;
  /** False when the Hub takes no reservations that day (closed, past, too far ahead, or none set up). */
  open: boolean;
  partySize: number;
  /** The largest party one reservation may be. */
  maxParty: number;
  slots: Slot[];
};

export type ReservationReceipt = {
  reference: string;
  /** Secret: lets the guest (and only the guest) check the answer. Not stored. */
  statusToken: string;
  date: string;
  time: string;
  partySize: number;
  createdAt: string;
};

export type ReservationStatus = { reference: string; state: ReservationState; reason: string | null; decidedAt: string | null; date: string; time: string; partySize: number };

export type ReservationView = {
  reservationId: string; reference: string; date: string; time: string; partySize: number;
  guestName: string; guestPhone: string; note: string | null; state: ReservationState; declineReason: string | null;
  createdAt: string; decidedAt: string | null;
};

/** A request the Hub will not take; `reason` is safe to show the guest. */
export class ReservationRefused extends Error {
  constructor(public readonly reason: string) {
    super(`ReservationRefused: ${reason}`);
    this.name = "ReservationRefused";
  }
}
export class ReservationNotFound extends Error {
  constructor(public readonly reservationId: string) {
    super(`ReservationNotFound: ${reservationId}`);
    this.name = "ReservationNotFound";
  }
}
export class ReservationAlreadyDecided extends Error {
  constructor(public readonly reservationId: string) {
    super(`ReservationAlreadyDecided: ${reservationId}`);
    this.name = "ReservationAlreadyDecided";
  }
}

// ── Pure rules ───────────────────────────────────────────────────────────────

function minutes(t: string): number {
  return Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
}
const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** Slot start times in a range: each slot ends by closing. */
export function slotTimes(range: { opens: string; closes: string }, slotMinutes: number): string[] {
  const out: string[] = [];
  for (let m = minutes(range.opens); m + slotMinutes <= minutes(range.closes); m += slotMinutes) out.push(clock(m));
  return out;
}

/** 0 = Sunday, for a YYYY-MM-DD date. */
export const weekdayOf = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();

/** Whole days from `a` to `b` (both YYYY-MM-DD). */
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** The wall-clock date and minute of `now` in a time zone. */
export function localNow(now: Date, timeZone: string): { date: string; minute: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

/**
 * Pure: the slots a party can book on a date. `booked` maps a slot time to seats already held
 * (waiting and accepted requests). A slot that is too soon (minimum notice) is left out.
 */
export function availabilityFor(
  settings: ReservationSettings,
  date: string,
  partySize: number,
  booked: ReadonlyMap<string, number>,
  now: { date: string; minute: number },
): Availability {
  const closed = { date, open: false, partySize, maxParty: settings.maxParty, slots: [] };
  const ahead = daysBetween(now.date, date);
  if (ahead < 0 || ahead > settings.daysAhead) return closed;
  const range = settings.hours.find((h) => h.weekday === weekdayOf(date));
  if (!range) return closed;
  const earliest = now.minute + settings.minNoticeMinutes - ahead * 1440; // minutes into `date`
  const slots = slotTimes(range, settings.slotMinutes)
    .filter((t) => minutes(t) >= earliest)
    .map((time) => {
      const seatsLeft = Math.max(0, settings.seatsPerSlot - (booked.get(time) ?? 0));
      return { time, seatsLeft, fits: partySize <= settings.maxParty && partySize <= seatsLeft };
    });
  return { date, open: slots.length > 0, partySize, maxParty: settings.maxParty, slots };
}

/** Pure: why a request cannot be taken, or null when it can. The words are safe to show the guest. */
export function checkRequest(
  settings: ReservationSettings | null,
  request: { date: string; time: string; partySize: number },
  booked: ReadonlyMap<string, number>,
  now: { date: string; minute: number },
): string | null {
  if (!settings) return "this restaurant does not take reservations online";
  if (request.partySize > settings.maxParty) return `online reservations are for up to ${settings.maxParty} people; please call the restaurant`;
  const a = availabilityFor(settings, request.date, request.partySize, booked, now);
  if (!a.open) return "the restaurant does not take reservations for that day";
  const slot = a.slots.find((s) => s.time === request.time);
  if (!slot) return "that time is not one of the restaurant's reservation times";
  if (!slot.fits) return slot.seatsLeft === 0 ? "that time is full" : `only ${slot.seatsLeft} seats are left at that time`;
  return null;
}

// ── Settings ─────────────────────────────────────────────────────────────────

/** The Hub's reservation settings, or null when it takes no reservations. */
export function getReservationSettings(db: ErpDb | Conn, hubId: string): ReservationSettings | null {
  const s = db.select().from(reservationSettings).where(eq(reservationSettings.hubId, hubId)).get();
  if (!s) return null;
  const hours = db.select().from(reservationHours).where(eq(reservationHours.hubId, hubId)).orderBy(asc(reservationHours.weekday)).all();
  return {
    timeZone: s.timeZone, slotMinutes: s.slotMinutes, seatsPerSlot: s.seatsPerSlot, maxParty: s.maxParty, daysAhead: s.daysAhead,
    minNoticeMinutes: s.minNoticeMinutes, hours: hours.map((h) => ({ weekday: h.weekday, opens: h.opens, closes: h.closes })),
  };
}

/** Set (or replace) the settings and hours. Requests already made keep their slots. Throws ZodError. */
export function saveReservationSettings(db: ErpDb, hubId: string, input: unknown, now: Date = new Date()): ReservationSettings {
  const s = ReservationSettingsInputSchema.parse(input);
  db.transaction((tx) => {
    const row = { timeZone: s.timeZone, slotMinutes: s.slotMinutes, seatsPerSlot: s.seatsPerSlot, maxParty: s.maxParty, daysAhead: s.daysAhead, minNoticeMinutes: s.minNoticeMinutes, updatedAt: now.toISOString() };
    tx.insert(reservationSettings).values({ hubId, ...row }).onConflictDoUpdate({ target: reservationSettings.hubId, set: row }).run();
    tx.delete(reservationHours).where(eq(reservationHours.hubId, hubId)).run();
    for (const h of s.hours) tx.insert(reservationHours).values({ hubId, ...h }).run();
  });
  return s;
}

// ── Seats held ───────────────────────────────────────────────────────────────

type Conn = ErpDb | Parameters<Parameters<ErpDb["transaction"]>[0]>[0];

function bookedOn(db: Conn, hubId: string, date: string): Map<string, number> {
  const rows = db.select({ time: reservations.time, seats: sum(reservations.partySize) }).from(reservations)
    .where(and(eq(reservations.hubId, hubId), eq(reservations.date, date), inArray(reservations.status, ["waiting", "accepted"])))
    .groupBy(reservations.time).all();
  return new Map(rows.map((r) => [r.time, Number(r.seats ?? 0)]));
}

/** What a party can book on a date. Closed (no slots) when the Hub takes no reservations. */
export function reservationAvailability(db: ErpDb, hubId: string, query: unknown, now: Date = new Date()): Availability {
  const q = AvailabilityQuerySchema.parse(query);
  const settings = getReservationSettings(db, hubId);
  if (!settings) return { date: q.date, open: false, partySize: q.partySize, maxParty: 0, slots: [] };
  return availabilityFor(settings, q.date, q.partySize, bookedOn(db, hubId, q.date), localNow(now, settings.timeZone));
}

// ── Guest side ───────────────────────────────────────────────────────────────

const REF_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O, 1/I/L

/** Pure: a reference a guest can read out on the phone, e.g. "RS-7K2Q9M". */
export function reservationReference(nextIndex: (max: number) => number): string {
  let s = "";
  for (let i = 0; i < 6; i++) s += REF_ALPHABET[nextIndex(REF_ALPHABET.length)];
  return `RS-${s}`;
}

/**
 * Take a guest's request. The seat check and the insert are one transaction, so the last seats
 * go to one guest only. Throws ReservationRefused with a reason the guest can read.
 */
export function placeReservation(
  db: ErpDb,
  hubId: string,
  input: unknown,
  deps: { newId?: () => string; now?: Date; nextIndex?: (max: number) => number; newToken?: () => string } = {},
): ReservationReceipt {
  const parsed = ReservationRequestSchema.safeParse(input);
  if (!parsed.success) throw new ReservationRefused(parsed.error.issues[0]?.message ?? "the request is not valid");
  const req = parsed.data;
  const now = deps.now ?? new Date();
  const nextIndex = deps.nextIndex ?? ((max: number) => randomInt(max));

  return db.transaction((tx) => {
    const settings = getReservationSettings(tx, hubId);
    const why = checkRequest(settings, req, bookedOn(tx, hubId, req.date), settings ? localNow(now, settings.timeZone) : { date: "", minute: 0 });
    if (why) throw new ReservationRefused(why);
    let reference = reservationReference(nextIndex);
    for (let tries = 0; tx.select({ r: reservations.reference }).from(reservations).where(eq(reservations.reference, reference)).get(); tries++) {
      if (tries > 20) throw new Error("could not find a free reservation reference");
      reference = reservationReference(nextIndex);
    }
    const statusToken = (deps.newToken ?? (() => randomBytes(24).toString("base64url")))();
    tx.insert(reservations).values({
      id: (deps.newId ?? randomUUID)(), hubId, reference, date: req.date, time: req.time, partySize: req.partySize,
      guestName: req.guestName, guestPhone: req.guestPhone, note: req.note || null, status: "waiting",
      statusTokenHash: hashToken(statusToken), createdAt: now.toISOString(),
    }).run();
    return { reference, statusToken, date: req.date, time: req.time, partySize: req.partySize, createdAt: now.toISOString() };
  });
}

/** The answer for the holder of a status token, or null for an unknown token. */
export function reservationStatus(db: ErpDb, token: string): ReservationStatus | null {
  if (typeof token !== "string" || token.length < 16 || token.length > 128) return null;
  const r = db.select().from(reservations).where(eq(reservations.statusTokenHash, hashToken(token))).get();
  if (!r) return null;
  return { reference: r.reference, state: r.status as ReservationState, reason: r.declineReason, decidedAt: r.decidedAt, date: r.date, time: r.time, partySize: r.partySize };
}

// ── Owner side ───────────────────────────────────────────────────────────────

const toView = (r: typeof reservations.$inferSelect): ReservationView => ({
  reservationId: r.id, reference: r.reference, date: r.date, time: r.time, partySize: r.partySize, guestName: r.guestName,
  guestPhone: r.guestPhone, note: r.note, state: r.status as ReservationState, declineReason: r.declineReason, createdAt: r.createdAt, decidedAt: r.decidedAt,
});

/** The Hub's reservations for a date (or all from `from` on), in time order, capped. */
export function listReservations(db: ErpDb, hubId: string, filter: { date?: string } = {}): ReservationView[] {
  if (filter.date !== undefined) isoDate.parse(filter.date);
  return db.select().from(reservations)
    .where(filter.date ? and(eq(reservations.hubId, hubId), eq(reservations.date, filter.date)) : eq(reservations.hubId, hubId))
    .orderBy(asc(reservations.date), asc(reservations.time), asc(reservations.createdAt)).limit(500).all().map(toView);
}

function decide(db: ErpDb, hubId: string, reservationId: string, to: "accepted" | "declined", reason: string | null, now: Date): ReservationView {
  if (!z.uuid().safeParse(reservationId).success) throw new ReservationNotFound(reservationId);
  return db.transaction((tx) => {
    const r = tx.select().from(reservations).where(and(eq(reservations.id, reservationId), eq(reservations.hubId, hubId))).get();
    if (!r) throw new ReservationNotFound(reservationId);
    const done = tx.update(reservations).set({ status: to, declineReason: reason, decidedAt: now.toISOString() })
      .where(and(eq(reservations.id, reservationId), eq(reservations.status, "waiting"))).run().changes === 1;
    if (!done) throw new ReservationAlreadyDecided(reservationId);
    return toView(tx.select().from(reservations).where(eq(reservations.id, reservationId)).get()!);
  });
}

/** waiting -> accepted, once. */
export const acceptReservation = (db: ErpDb, hubId: string, reservationId: string, deps: { now?: Date } = {}): ReservationView =>
  decide(db, hubId, reservationId, "accepted", null, deps.now ?? new Date());

/** waiting -> declined, once; the seats are free again. The reason (optional) is shown to the guest. */
export function declineReservation(db: ErpDb, hubId: string, reservationId: string, input: unknown, deps: { now?: Date } = {}): ReservationView {
  const { reason } = ReservationDeclineSchema.parse(input ?? {});
  return decide(db, hubId, reservationId, "declined", reason || null, deps.now ?? new Date());
}
