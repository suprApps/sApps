import { listBoms } from "$lib/services/domainApi.js";

export async function load() {
  return { result: await listBoms() };
}
