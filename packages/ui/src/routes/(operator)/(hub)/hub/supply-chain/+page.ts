import { listShipments } from "$lib/services/domainApi.js";

export async function load() {
  return { result: await listShipments() };
}
