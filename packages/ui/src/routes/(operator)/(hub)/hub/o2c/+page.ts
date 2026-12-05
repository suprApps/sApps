import { listSalesOrders, SALES_ORDER_STATUSES, type SalesOrderStatus } from "$lib/services/domainApi.js";

export async function load({ url }: { url: URL }) {
  const raw = url.searchParams.get("status");
  const status = (SALES_ORDER_STATUSES as readonly string[]).includes(raw ?? "") ? (raw as SalesOrderStatus) : undefined;
  return { status: status ?? null, result: await listSalesOrders(status) };
}
