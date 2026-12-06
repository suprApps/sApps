/**
 * Reservations, owner side (EatOut), mounted by uiServer.ts behind its token check.
 *
 *   GET  /api/reservations/settings              → { settings }        null when reservations are off
 *   PUT  /api/reservations/settings              → { settings }        body: ReservationSettingsInput
 *   GET  /api/reservations?date=YYYY-MM-DD       → { reservations }    that day, or all when no date (capped)
 *   POST /api/reservations/<id>/accept           → { reservation }     no body
 *   POST /api/reservations/<id>/decline          → { reservation }     body { reason? } (shown to the guest)
 *
 * Eatery Hubs only (403). Writes need an active Hub (409 HUB_READ_ONLY). A bad body or query: 400.
 * Unknown reservation: 404. Already decided: 409 ALREADY_DECIDED.
 */
import { ZodError } from "zod";
import type { Vertical } from "@sapps/shared-schemas";
import type { ErpDb } from "@sapps/erp-domain/db";
import {
  acceptReservation, declineReservation, getReservationSettings, listReservations, reservationsEnabled, saveReservationSettings,
  ReservationAlreadyDecided, ReservationNotFound,
} from "@sapps/erp-domain";
import { RouteError, queryOf } from "./uiRouteKit.js";

export type ReservationRouteDeps = { erpDb: ErpDb; vertical: Vertical; writable: () => boolean; reservationHubId: string; now?: () => Date };

const DECIDE = /^\/api\/reservations\/([0-9a-fA-F-]{36})\/(accept|decline)$/;

export const isReservationPath = (path: string): boolean => path === "/api/reservations" || path.startsWith("/api/reservations/");
/** True for the routes that take a JSON body. */
export const reservationNeedsBody = (path: string, method: string): boolean =>
  (method === "PUT" && path === "/api/reservations/settings") || (method === "POST" && /\/decline$/.test(path));

export function reservationRoute(deps: ReservationRouteDeps, method: string, url: URL, body?: unknown): unknown | null {
  const path = url.pathname;
  if (!isReservationPath(path)) return null;
  if (!reservationsEnabled(deps.vertical)) throw new RouteError(403, "MODULE_NOT_ENABLED");
  const hubId = deps.reservationHubId;
  const now = deps.now?.() ?? new Date();
  const write = () => {
    if (!deps.writable()) throw new RouteError(409, "HUB_READ_ONLY");
  };
  try {
    if (path === "/api/reservations/settings") {
      if (url.search !== "") throw new RouteError(400, "BAD_QUERY");
      if (method === "GET") return { settings: getReservationSettings(deps.erpDb, hubId) };
      if (method !== "PUT") throw new RouteError(405, "METHOD_NOT_ALLOWED");
      write();
      return { settings: saveReservationSettings(deps.erpDb, hubId, body, now) };
    }
    if (path === "/api/reservations") {
      if (method !== "GET") throw new RouteError(405, "METHOD_NOT_ALLOWED");
      const q = queryOf(url);
      if (Object.keys(q).some((k) => k !== "date")) throw new RouteError(400, "BAD_QUERY");
      return { reservations: listReservations(deps.erpDb, hubId, q.date !== undefined ? { date: String(q.date) } : {}) };
    }
    const m = DECIDE.exec(path);
    if (!m) throw new RouteError(404, "NOT_FOUND");
    if (method !== "POST") throw new RouteError(405, "METHOD_NOT_ALLOWED");
    if (url.search !== "") throw new RouteError(400, "BAD_QUERY");
    write();
    const reservation = m[2] === "accept"
      ? acceptReservation(deps.erpDb, hubId, m[1]!, { now })
      : declineReservation(deps.erpDb, hubId, m[1]!, body, { now });
    return { reservation };
  } catch (error) {
    if (error instanceof ZodError) throw new RouteError(400, "BAD_REQUEST");
    if (error instanceof ReservationNotFound) throw new RouteError(404, "NOT_FOUND");
    if (error instanceof ReservationAlreadyDecided) throw new RouteError(409, "ALREADY_DECIDED");
    throw error;
  }
}
