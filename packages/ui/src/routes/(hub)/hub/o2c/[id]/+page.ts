import { getSalesOrder } from "$lib/services/domainApi.js";

export async function load({ params }: { params: { id: string } }) {
  return { result: await getSalesOrder(params.id) };
}
