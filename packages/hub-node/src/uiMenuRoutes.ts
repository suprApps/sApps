/**
 * Menu routes for the Hub owner's UI (TASK-UI-031), mounted by uiServer.ts behind its token check.
 *
 *   GET   /api/menu          → { items }
 *   POST  /api/menu          → { item }   body: { name, description?, category?, priceMinor, available?, position? }
 *   PATCH /api/menu/<itemId> → { item }   body: any of those fields; only they change
 *
 * Eatery Hubs only (403 MODULE_NOT_ENABLED otherwise). Writes need an active Hub (409 HUB_READ_ONLY).
 * A body that does not check out is 400 BAD_REQUEST. Items are never deleted: mark them unavailable.
 */
import { ZodError } from "zod";
import type { Vertical } from "@sapps/shared-schemas";
import type { ErpDb } from "@sapps/erp-domain/db";
import { addMenuItem, listMenu, menuEnabled, MenuItemNotFound, updateMenuItem } from "@sapps/erp-domain";
import { RouteError } from "./uiRouteKit.js";

export type MenuRouteDeps = { erpDb: ErpDb; vertical: Vertical; menuHubId: string; writable: () => boolean; now?: () => Date };

/** Is this a menu path? The server reads a JSON body for POST/PATCH before calling menuRoute. */
export const isMenuPath = (path: string): boolean => path === "/api/menu" || path.startsWith("/api/menu/");

export function menuRoute(deps: MenuRouteDeps, method: string, url: URL, body?: unknown): unknown | null {
  const path = url.pathname;
  if (!isMenuPath(path)) return null;
  if (!menuEnabled(deps.vertical)) throw new RouteError(403, "MODULE_NOT_ENABLED");
  if (url.search !== "") throw new RouteError(400, "BAD_QUERY");
  const now = deps.now?.() ?? new Date();
  const write = (fn: () => unknown) => {
    if (!deps.writable()) throw new RouteError(409, "HUB_READ_ONLY");
    try {
      return fn();
    } catch (error) {
      if (error instanceof ZodError) throw new RouteError(400, "BAD_REQUEST");
      if (error instanceof MenuItemNotFound) throw new RouteError(404, "NOT_FOUND");
      throw error;
    }
  };

  if (path === "/api/menu") {
    if (method === "GET") return { items: listMenu(deps.erpDb, deps.menuHubId) };
    if (method === "POST") return write(() => ({ item: addMenuItem(deps.erpDb, deps.menuHubId, body, { now }) }));
    throw new RouteError(405, "METHOD_NOT_ALLOWED");
  }
  const one = /^\/api\/menu\/([0-9a-fA-F-]{36})$/.exec(path);
  if (!one) throw new RouteError(404, "NOT_FOUND");
  if (method !== "PATCH") throw new RouteError(405, "METHOD_NOT_ALLOWED");
  return write(() => ({ item: updateMenuItem(deps.erpDb, deps.menuHubId, one[1]!, body, { now }) }));
}
