import { listInboundDisputes, listSalesOrders, SALES_ORDER_STATUSES, type SalesOrderStatus } from "$lib/services/domainApi.js";

export async function load({ url }: { url: URL }) {
  const raw = url.searchParams.get("status");
  const status = (SALES_ORDER_STATUSES as readonly string[]).includes(raw ?? "") ? (raw as SalesOrderStatus) : undefined;
  const [result, disputes] = await Promise.all([listSalesOrders(status), listInboundDisputes()]);
  return { status: status ?? null, result, disputes };
}
