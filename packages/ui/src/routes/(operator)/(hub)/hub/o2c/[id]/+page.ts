import { getSalesOrder } from "$lib/services/domainApi.js";

export async function load({ params, depends }: { params: { id: string }; depends: (key: string) => void }) {
  depends("app:sales-order");
  return { result: await getSalesOrder(params.id) };
}
