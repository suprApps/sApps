import { listPurchaseOrders, PO_STATUSES, type PoStatus } from "$lib/services/domainApi.js";
import { sortFrom } from "$lib/p2pView.js";

export async function load({ url }: { url: URL }) {
  const raw = url.searchParams.get("status");
  const status = (PO_STATUSES as readonly string[]).includes(raw ?? "") ? (raw as PoStatus) : undefined;
  return { status: status ?? null, sort: sortFrom(url.searchParams), now: Date.now(), result: await listPurchaseOrders(status) };
}
