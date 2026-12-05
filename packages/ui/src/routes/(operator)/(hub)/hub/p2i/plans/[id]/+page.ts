import { getPlanRequirements, getProductionPlan } from "$lib/services/domainApi.js";

export async function load({ params, depends }: { params: { id: string }; depends: (key: string) => void }) {
  depends("app:plan");
  const [result, requirements] = await Promise.all([getProductionPlan(params.id), getPlanRequirements(params.id)]);
  return { result, requirements };
}
