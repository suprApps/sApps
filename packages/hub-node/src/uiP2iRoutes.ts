/**
 * P2I read routes for the Hub's UI (TASK-UI-020), mounted by uiServer.ts behind its token check.
 *
 *   GET /api/p2i/plans?status=&limit=                         → { plans }
 *   GET /api/p2i/plans/<planId>                               → { plan }
 *   GET /api/p2i/inventory?sku=&lotId=&reason=&from=&to=&limit= → { entries, lotTracking, pendingChanges }
 *   GET /api/p2i/lots/<lotId>                                 → { lot }
 *
 * A Hub whose vertical has no P2I module gets 403 MODULE_NOT_ENABLED (the rule pack decides, here on
 * the server, not only in the UI). Unknown or bad query parameters give 400. Read-only.
 */
import type { Vertical } from "@sapps/shared-schemas";
import type { ErpDb } from "@sapps/erp-domain/db";
import {
  getLotView, getProductionPlanView, isModuleEnabled, listInventoryLog, listProductionPlans, lotTrackingInUse,
  pendingChangeCount, InventoryFilterSchema, PlanFilterSchema,
} from "@sapps/erp-domain";

export class RouteError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

const NUMERIC = new Set(["limit"]);

/** Query string to a plain object; `limit` as a number. Repeated keys are refused. */
function queryOf(url: URL): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of url.searchParams) {
    if (key in out) throw new RouteError(400, "BAD_QUERY");
    if (NUMERIC.has(key)) {
      if (!/^\d{1,4}$/.test(value)) throw new RouteError(400, "BAD_QUERY");
      out[key] = Number(value);
    } else out[key] = value;
  }
  return out;
}

/** Answer a /api/p2i/ request, or return null when the path is not one of these routes. */
export function p2iRoute(deps: { erpDb: ErpDb; vertical: Vertical }, method: string, url: URL): unknown | null {
  const path = url.pathname;
  if (!path.startsWith("/api/p2i/")) return null;
  if (method !== "GET") throw new RouteError(405, "METHOD_NOT_ALLOWED");
  if (!isModuleEnabled(deps.vertical, "P2I")) throw new RouteError(403, "MODULE_NOT_ENABLED");

  if (path === "/api/p2i/plans") {
    const filter = PlanFilterSchema.safeParse(queryOf(url));
    if (!filter.success) throw new RouteError(400, "BAD_QUERY");
    return { plans: listProductionPlans(deps.erpDb, filter.data) };
  }
  if (path === "/api/p2i/inventory") {
    const filter = InventoryFilterSchema.safeParse(queryOf(url));
    if (!filter.success) throw new RouteError(400, "BAD_QUERY");
    return { entries: listInventoryLog(deps.erpDb, filter.data), lotTracking: lotTrackingInUse(deps.erpDb), pendingChanges: pendingChangeCount(deps.erpDb) };
  }
  const plan = /^\/api\/p2i\/plans\/([^/]+)$/.exec(path);
  if (plan) {
    const found = getProductionPlanView(deps.erpDb, decodeURIComponent(plan[1]!));
    if (!found) throw new RouteError(404, "NOT_FOUND");
    return { plan: found };
  }
  const lot = /^\/api\/p2i\/lots\/([^/]+)$/.exec(path);
  if (lot) {
    const found = getLotView(deps.erpDb, decodeURIComponent(lot[1]!));
    if (!found) throw new RouteError(404, "NOT_FOUND");
    return { lot: found };
  }
  throw new RouteError(404, "NOT_FOUND");
}
