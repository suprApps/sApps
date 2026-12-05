/**
 * P2I routes for the Hub's UI (TASK-UI-020), mounted by uiServer.ts behind its token check.
 *
 *   GET  /api/p2i/plans?status=&limit=                         → { plans }
 *   GET  /api/p2i/plans/<planId>                               → { plan }
 *   GET  /api/p2i/plans/<planId>/requirements                  → { requirements }  (what a run takes and makes)
 *   POST /api/p2i/plans/<planId>/start                         → { planId, status: "active" }     draft -> active
 *   POST /api/p2i/plans/<planId>/execute                       → { planId, status: "completed", lotId }
 *   GET  /api/p2i/inventory?sku=&lotId=&reason=&from=&to=&limit= → { entries, lotTracking, pendingChanges }
 *   GET  /api/p2i/lots/<lotId>                                 → { lot }
 *
 * A Hub whose vertical has no P2I module gets 403 MODULE_NOT_ENABLED (the rule pack decides, here on
 * the server, not only in the UI). Unknown or bad query parameters give 400. Start and execute take no
 * body and need an active Hub (409 HUB_READ_ONLY); a plan in the wrong state is 409 PLAN_STATE; a plan
 * that cannot run now is 409 PLAN_NOT_READY with the problems listed.
 */
import { randomUUID } from "node:crypto";
import type { Vertical } from "@sapps/shared-schemas";
import type { ErpDb } from "@sapps/erp-domain/db";
import {
  getLotView, getProductionPlanView, isModuleEnabled, listInventoryLog, listProductionPlans, lotTrackingInUse,
  pendingChangeCount, InventoryFilterSchema, PlanFilterSchema,
  planRequirements, startProductionPlan, executeProductionPlan, PlanNotFound, PlanStateError, PlanNotReady, BomNotFound,
} from "@sapps/erp-domain";

import { RouteError, queryOf } from "./uiRouteKit.js";

export { RouteError };

export type P2iRouteDeps = {
  erpDb: ErpDb;
  vertical: Vertical;
  /** True when the Hub may change data (lifecycle status `active`). Without it, writes are refused. */
  writable?: () => boolean;
  /** The Hub user running a plan; recorded on its stock movements. */
  actorDid?: string;
  now?: () => Date;
  newId?: () => string;
};

/** A refused run, with the reasons the UI shows. */
export class PlanNotReadyError extends RouteError {
  constructor(readonly problems: unknown[]) {
    super(409, "PLAN_NOT_READY");
  }
}

const UUID = "[0-9a-fA-F-]{36}";

function planCommand(deps: P2iRouteDeps, planId: string, action: "start" | "execute"): unknown {
  if (!deps.writable?.() || !deps.actorDid) throw new RouteError(409, "HUB_READ_ONLY");
  const now = deps.now?.() ?? new Date();
  try {
    if (action === "start") return startProductionPlan(deps.erpDb, planId, now);
    const r = executeProductionPlan(deps.erpDb, planId, { actorDid: deps.actorDid, newId: deps.newId ?? randomUUID, now });
    return { planId: r.planId, status: r.status, lotId: r.lotId };
  } catch (error) {
    if (error instanceof PlanNotFound) throw new RouteError(404, "NOT_FOUND");
    if (error instanceof PlanStateError) throw new RouteError(409, "PLAN_STATE");
    if (error instanceof PlanNotReady) throw new PlanNotReadyError(error.problems);
    throw error;
  }
}

/** Answer a /api/p2i/ request, or return null when the path is not one of these routes. */
export function p2iRoute(deps: P2iRouteDeps, method: string, url: URL): unknown | null {
  const path = url.pathname;
  if (!path.startsWith("/api/p2i/")) return null;
  if (!isModuleEnabled(deps.vertical, "P2I")) throw new RouteError(403, "MODULE_NOT_ENABLED");

  const command = new RegExp(`^/api/p2i/plans/(${UUID})/(start|execute)$`).exec(path);
  if (command) {
    if (method !== "POST") throw new RouteError(405, "METHOD_NOT_ALLOWED");
    if (url.search !== "") throw new RouteError(400, "BAD_QUERY");
    return planCommand(deps, command[1]!, command[2] as "start" | "execute");
  }

  if (method !== "GET") throw new RouteError(405, "METHOD_NOT_ALLOWED");
  const needs = /^\/api\/p2i\/plans\/([^/]+)\/requirements$/.exec(path);
  if (needs) {
    try {
      return { requirements: planRequirements(deps.erpDb, decodeURIComponent(needs[1]!)) };
    } catch (error) {
      if (error instanceof PlanNotFound || error instanceof BomNotFound) throw new RouteError(404, "NOT_FOUND");
      throw error;
    }
  }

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
