// Pure helpers for the owner's reservation settings form: seven weekday rows <-> the Hub's settings.
import type { ReservationSettings } from "$lib/services/domainApi.js";

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

export type DayRow = { weekday: number; open: boolean; opens: string; closes: string };
export type SettingsForm = Omit<ReservationSettings, "hours"> & { days: DayRow[] };

export const DEFAULT_FORM: SettingsForm = {
  timeZone: "Africa/Johannesburg", slotMinutes: 60, seatsPerSlot: 20, maxParty: 8, daysAhead: 30, minNoticeMinutes: 120,
  days: WEEKDAYS.map((_, weekday) => ({ weekday, open: false, opens: "18:00", closes: "22:00" })),
};

/** The form for stored settings, or the default when reservations are off. */
export function formFrom(settings: ReservationSettings | null): SettingsForm {
  if (!settings) return structuredClone(DEFAULT_FORM);
  const { hours, ...rest } = settings;
  return {
    ...rest,
    days: WEEKDAYS.map((_, weekday) => {
      const h = hours.find((x) => x.weekday === weekday);
      return h ? { weekday, open: true, opens: h.opens, closes: h.closes } : { weekday, open: false, opens: "18:00", closes: "22:00" };
    }),
  };
}

/** The settings to send: only the open days become hours. */
export function settingsFrom(form: SettingsForm): ReservationSettings {
  const { days, ...rest } = form;
  return { ...rest, hours: days.filter((d) => d.open).map(({ weekday, opens, closes }) => ({ weekday, opens, closes })) };
}

/** A first check in words before sending; the Hub checks again. Null when it looks right. */
export function formProblem(form: SettingsForm): string | null {
  const n = (v: number, lo: number, hi: number) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!n(form.slotMinutes, 15, 240)) return "A slot is 15 to 240 minutes.";
  if (!n(form.seatsPerSlot, 1, 500)) return "Seats per slot is 1 to 500.";
  if (!n(form.maxParty, 1, form.seatsPerSlot)) return "The largest party is 1 up to the seats per slot.";
  if (!n(form.daysAhead, 0, 365)) return "Days ahead is 0 to 365.";
  if (!n(form.minNoticeMinutes, 0, 10_080)) return "Notice is 0 to 10 080 minutes (a week).";
  for (const d of form.days.filter((x) => x.open)) {
    if (!(d.opens < d.closes)) return `${WEEKDAYS[d.weekday]}: closing must be after opening.`;
  }
  return null;
}
