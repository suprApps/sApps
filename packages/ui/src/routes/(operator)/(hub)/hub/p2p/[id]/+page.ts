import { getPurchaseOrder } from "$lib/services/domainApi.js";

export async function load({ params, url, depends }: { params: { id: string }; url: URL; depends: (key: string) => void }) {
  depends("app:purchase-order");
  return { review: url.searchParams.get("review") === "1", result: await getPurchaseOrder(params.id) };
}
