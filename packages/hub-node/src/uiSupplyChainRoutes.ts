/**
 * Supply-chain read routes for the Hub's UI (TASK-UI-024), mounted by uiServer.ts behind its token check.
 *
 *   GET /api/supply-chain/shipments?limit=          → { shipments }
 *   GET /api/supply-chain/shipments/<shipmentId>    → { timeline }  (events in order, gaps, early events)
 *
 * A vertical without Supply Chain (Eatery, Workshop, Real Estate) gets 403 MODULE_NOT_ENABLED. Read-only.
 * `hubNameOf` names a Hub DID when this Hub knows the name (today: only its own).
 */
import type { Vertical } from "@sapps/shared-schemas";
import type { ErpDb } from "@sapps/erp-domain/db";
import { getCustodyTimeline, isModuleEnabled, listShipments, ShipmentListFilterSchema } from "@sapps/erp-domain";
import { RouteError, queryOf } from "./uiRouteKit.js";

export type SupplyChainRouteDeps = { erpDb: ErpDb; vertical: Vertical; hubNameOf: (did: string) => string | null };

/** Answer a /api/supply-chain/ request, or return null when the path is not one of these routes. */
export function supplyChainRoute(deps: SupplyChainRouteDeps, method: string, url: URL): unknown | null {
  const path = url.pathname;
  if (!path.startsWith("/api/supply-chain/")) return null;
  if (method !== "GET") throw new RouteError(405, "METHOD_NOT_ALLOWED");
  if (!isModuleEnabled(deps.vertical, "SupplyChain")) throw new RouteError(403, "MODULE_NOT_ENABLED");

  if (path === "/api/supply-chain/shipments") {
    const filter = ShipmentListFilterSchema.safeParse(queryOf(url));
    if (!filter.success) throw new RouteError(400, "BAD_QUERY");
    return { shipments: listShipments(deps.erpDb, filter.data) };
  }
  const one = /^\/api\/supply-chain\/shipments\/([^/]+)$/.exec(path);
  if (one) {
    const timeline = getCustodyTimeline(deps.erpDb, decodeURIComponent(one[1]!), { nameOf: deps.hubNameOf });
    if (!timeline) throw new RouteError(404, "NOT_FOUND");
    return { timeline };
  }
  throw new RouteError(404, "NOT_FOUND");
}
