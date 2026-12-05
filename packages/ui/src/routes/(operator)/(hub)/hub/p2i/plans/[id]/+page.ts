import { getProductionPlan } from "$lib/services/domainApi.js";

export async function load({ params }: { params: { id: string } }) {
  return { result: await getProductionPlan(params.id) };
}
