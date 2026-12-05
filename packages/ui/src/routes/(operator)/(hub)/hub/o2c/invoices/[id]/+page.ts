import { getCustomerInvoice } from "$lib/services/domainApi.js";

export async function load({ params }: { params: { id: string } }) {
  return { result: await getCustomerInvoice(params.id) };
}
