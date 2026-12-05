/**
 * Order-to-Cash read routes for the Hub's UI (TASK-UI-023), mounted by uiServer.ts behind its token check.
 *
 *   GET /api/o2c/orders?status=&variant=&limit=   → { orders }
 *   GET /api/o2c/orders/<orderId>                 → { order }    (lines, dispatches, invoices)
 *   GET /api/o2c/invoices/<invoiceId>             → { invoice }  (lines, amendment history)
 *   GET /api/o2c/disputes?limit=                  → { disputes }  (invoice lines buyers disputed)
 *
 * A vertical without O2C gets 403 MODULE_NOT_ENABLED. Read-only. An amendment names who made it with
 * `nameOf` (the roster name); the stored DID is never sent.
 */
import type { Vertical } from "@sapps/shared-schemas";
import type { ErpDb } from "@sapps/erp-domain/db";
import { getCustomerInvoiceView, getSalesOrderView, isModuleEnabled, listInboundDisputes, listSalesOrders, SalesOrderFilterSchema } from "@sapps/erp-domain";
import { RouteError, queryOf } from "./uiRouteKit.js";

export type O2cRouteDeps = {
  erpDb: ErpDb;
  vertical: Vertical;
  nameOf: (did: string) => string | null;
  /** Buyer names from the Hub name directory (self-declared). */
  hubNameOf?: (did: string) => string | null;
};

/** Answer a /api/o2c/ request, or return null when the path is not one of these routes. */
export function o2cRoute(deps: O2cRouteDeps, method: string, url: URL): unknown | null {
  const path = url.pathname;
  if (!path.startsWith("/api/o2c/")) return null;
  if (method !== "GET") throw new RouteError(405, "METHOD_NOT_ALLOWED");
  if (!isModuleEnabled(deps.vertical, "O2C")) throw new RouteError(403, "MODULE_NOT_ENABLED");

  if (path === "/api/o2c/orders") {
    const filter = SalesOrderFilterSchema.safeParse(queryOf(url));
    if (!filter.success) throw new RouteError(400, "BAD_QUERY");
    return { orders: listSalesOrders(deps.erpDb, filter.data) };
  }
  const order = /^\/api\/o2c\/orders\/([^/]+)$/.exec(path);
  if (order) {
    const view = getSalesOrderView(deps.erpDb, decodeURIComponent(order[1]!));
    if (!view) throw new RouteError(404, "NOT_FOUND");
    return { order: view };
  }
  if (path === "/api/o2c/disputes") {
    const q = queryOf(url);
    if (Object.keys(q).some((k) => k !== "limit") || (q.limit !== undefined && (q.limit as number) < 1)) throw new RouteError(400, "BAD_QUERY");
    return { disputes: listInboundDisputes(deps.erpDb, { ...(q.limit !== undefined ? { limit: q.limit as number } : {}), ...(deps.hubNameOf ? { hubNameOf: deps.hubNameOf } : {}) }) };
  }
  const invoice = /^\/api\/o2c\/invoices\/([^/]+)$/.exec(path);
  if (invoice) {
    const view = getCustomerInvoiceView(deps.erpDb, decodeURIComponent(invoice[1]!), { nameOf: deps.nameOf });
    if (!view) throw new RouteError(404, "NOT_FOUND");
    return { invoice: view };
  }
  throw new RouteError(404, "NOT_FOUND");
}
