/**
 * Procure-to-Pay routes for the Hub's UI (TASK-UI-022), mounted by uiServer.ts behind its token check.
 *
 *   GET  /api/p2p/orders?status=&supplier=&limit=         → { orders }
 *   GET  /api/p2p/orders/<poId>                           → { order }  (lines, receipts, invoices, exceptions)
 *   POST /api/p2p/exceptions/<exceptionId>/resolve        → { exceptionId, poId, poStatus }  (accept the invoice)
 *   POST /api/p2p/exceptions/<exceptionId>/dispute        → { exceptionId, poId, poStatus }  (keep this Hub's figures)
 *
 * The rule pack decides on the server: a vertical without P2P gets 403 MODULE_NOT_ENABLED. Resolve and
 * dispute are the only writes: they need an active Hub (a suspended Hub is read-only, 409 HUB_READ_ONLY)
 * and take no body. An unknown exception is 404; one already decided is 409 ALREADY_RESOLVED.
 */
import type { Vertical } from "@sapps/shared-schemas";
import type { ErpDb } from "@sapps/erp-domain/db";
import {
  disputeMatchException, getPurchaseOrderView, isModuleEnabled, listPurchaseOrders, resolveMatchException,
  MatchExceptionAlreadyResolved, MatchExceptionNotFound, PoListFilterSchema, type DisputeSendDeps,
} from "@sapps/erp-domain";
import { RouteError, queryOf } from "./uiRouteKit.js";

export type P2pRouteDeps = {
  erpDb: ErpDb;
  vertical: Vertical;
  /** True when the Hub may change data (lifecycle status `active`). */
  writable: () => boolean;
  /** Supplier names from the Hub name directory (self-declared). */
  hubNameOf?: (did: string) => string | null;
  /** How a dispute reaches the supplier Hub. Without it, a dispute stays local. */
  notify?: DisputeSendDeps;
  now?: () => Date;
};

const UUID = "[0-9a-fA-F-]{36}";
const names = (deps: P2pRouteDeps) => (deps.hubNameOf ? { hubNameOf: deps.hubNameOf } : {});

/** Answer a /api/p2p/ request, or return null when the path is not one of these routes. */
export function p2pRoute(deps: P2pRouteDeps, method: string, url: URL): unknown | null {
  const path = url.pathname;
  if (!path.startsWith("/api/p2p/")) return null;
  if (!isModuleEnabled(deps.vertical, "P2P")) throw new RouteError(403, "MODULE_NOT_ENABLED");

  const decision = new RegExp(`^/api/p2p/exceptions/(${UUID})/(resolve|dispute)$`).exec(path);
  if (decision) {
    if (method !== "POST") throw new RouteError(405, "METHOD_NOT_ALLOWED");
    if (url.search !== "") throw new RouteError(400, "BAD_QUERY");
    if (!deps.writable()) throw new RouteError(409, "HUB_READ_ONLY");
    const now = deps.now?.() ?? new Date();
    try {
      return decision[2] === "resolve"
        ? resolveMatchException(deps.erpDb, decision[1]!, { now })
        : disputeMatchException(deps.erpDb, decision[1]!, { now, ...(deps.notify ? { notify: deps.notify } : {}) });
    } catch (error) {
      if (error instanceof MatchExceptionNotFound) throw new RouteError(404, "NOT_FOUND");
      if (error instanceof MatchExceptionAlreadyResolved) throw new RouteError(409, "ALREADY_RESOLVED");
      throw error;
    }
  }

  if (path.startsWith("/api/p2p/exceptions/")) throw new RouteError(404, "NOT_FOUND");

  if (method !== "GET") throw new RouteError(405, "METHOD_NOT_ALLOWED");
  if (path === "/api/p2p/orders") {
    const filter = PoListFilterSchema.safeParse(queryOf(url));
    if (!filter.success) throw new RouteError(400, "BAD_QUERY");
    return { orders: listPurchaseOrders(deps.erpDb, filter.data, names(deps)) };
  }
  const one = /^\/api\/p2p\/orders\/([^/]+)$/.exec(path);
  if (one) {
    const order = getPurchaseOrderView(deps.erpDb, decodeURIComponent(one[1]!), names(deps));
    if (!order) throw new RouteError(404, "NOT_FOUND");
    return { order };
  }
  throw new RouteError(404, "NOT_FOUND");
}
