/**
 * The owner decides on a guest order (EatOut), mounted by uiServer.ts behind its token check.
 *
 *   POST /api/guest-orders/<orderId>/accept    → { guest }   no body; the draft sales order is confirmed
 *   POST /api/guest-orders/<orderId>/decline   → { guest }   body { reason? } (max 200 characters, shown to the guest)
 *
 * Eatery Hubs only (403). Needs an active Hub (409 HUB_READ_ONLY). Not a guest order: 404. Already
 * accepted or declined: 409 ALREADY_DECIDED. A bad body: 400 BAD_REQUEST.
 */
import { ZodError } from "zod";
import type { Vertical } from "@sapps/shared-schemas";
import type { ErpDb } from "@sapps/erp-domain/db";
import { acceptGuestOrder, declineGuestOrder, GuestOrderAlreadyDecided, GuestOrderNotFound, menuEnabled } from "@sapps/erp-domain";
import { RouteError } from "./uiRouteKit.js";

export type GuestOrderRouteDeps = { erpDb: ErpDb; vertical: Vertical; writable: () => boolean; now?: () => Date };

const PATH = /^\/api\/guest-orders\/([0-9a-fA-F-]{36})\/(accept|decline)$/;

export const isGuestOrderPath = (path: string): boolean => path.startsWith("/api/guest-orders/");
/** True for the one route that takes a JSON body. */
export const guestOrderNeedsBody = (path: string, method: string): boolean => method === "POST" && /\/decline$/.test(path);

export function guestOrderRoute(deps: GuestOrderRouteDeps, method: string, url: URL, body?: unknown): unknown | null {
  if (!isGuestOrderPath(url.pathname)) return null;
  if (!menuEnabled(deps.vertical)) throw new RouteError(403, "MODULE_NOT_ENABLED");
  const m = PATH.exec(url.pathname);
  if (!m) throw new RouteError(404, "NOT_FOUND");
  if (method !== "POST") throw new RouteError(405, "METHOD_NOT_ALLOWED");
  if (url.search !== "") throw new RouteError(400, "BAD_QUERY");
  if (!deps.writable()) throw new RouteError(409, "HUB_READ_ONLY");
  const now = deps.now?.() ?? new Date();
  try {
    const guest = m[2] === "accept"
      ? acceptGuestOrder(deps.erpDb, m[1]!, { vertical: deps.vertical, now })
      : declineGuestOrder(deps.erpDb, m[1]!, body, { now });
    return { guest };
  } catch (error) {
    if (error instanceof ZodError) throw new RouteError(400, "BAD_REQUEST");
    if (error instanceof GuestOrderNotFound) throw new RouteError(404, "NOT_FOUND");
    if (error instanceof GuestOrderAlreadyDecided) throw new RouteError(409, "ALREADY_DECIDED");
    throw error;
  }
}
