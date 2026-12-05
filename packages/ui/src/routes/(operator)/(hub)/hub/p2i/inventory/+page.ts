import { getInventoryLog } from "$lib/services/domainApi.js";
import { inventoryFilterFrom } from "$lib/p2iFilters.js";

export async function load({ url }: { url: URL }) {
  const { form, query } = inventoryFilterFrom(url);
  return { form, result: await getInventoryLog(query) };
}
