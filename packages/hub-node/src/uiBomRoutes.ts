/**
 * BOM read routes for the Hub's UI (TASK-UI-021), mounted by uiServer.ts behind its token check.
 *
 *   GET /api/bom?limit=      → { boms }
 *   GET /api/bom/<bomId>     → { bom }   (a costed tree; costs are the Hub's own data)
 *
 * A Hub whose vertical has no BOM module gets 403 MODULE_NOT_ENABLED. Read-only.
 */
import type { Vertical } from "@sapps/shared-schemas";
import type { ErpDb } from "@sapps/erp-domain/db";
import { BomListFilterSchema, getBomView, isModuleEnabled, listBoms } from "@sapps/erp-domain";
import { RouteError, queryOf } from "./uiRouteKit.js";

/** Answer a /api/bom request, or return null when the path is not one of these routes. */
export function bomRoute(deps: { erpDb: ErpDb; vertical: Vertical }, method: string, url: URL): unknown | null {
  const path = url.pathname;
  if (path !== "/api/bom" && !path.startsWith("/api/bom/")) return null;
  if (method !== "GET") throw new RouteError(405, "METHOD_NOT_ALLOWED");
  if (!isModuleEnabled(deps.vertical, "BOM")) throw new RouteError(403, "MODULE_NOT_ENABLED");

  if (path === "/api/bom") {
    const filter = BomListFilterSchema.safeParse(queryOf(url));
    if (!filter.success) throw new RouteError(400, "BAD_QUERY");
    return { boms: listBoms(deps.erpDb, filter.data) };
  }
  const one = /^\/api\/bom\/([^/]+)$/.exec(path);
  if (one) {
    const bom = getBomView(deps.erpDb, decodeURIComponent(one[1]!));
    if (!bom) throw new RouteError(404, "NOT_FOUND");
    return { bom };
  }
  throw new RouteError(404, "NOT_FOUND");
}
