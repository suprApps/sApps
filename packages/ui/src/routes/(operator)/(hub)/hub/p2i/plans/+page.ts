import { listProductionPlans, PLAN_STATUSES, type PlanSummary } from "$lib/services/domainApi.js";

export async function load({ url }: { url: URL }) {
  const raw = url.searchParams.get("status");
  const status = (PLAN_STATUSES as readonly string[]).includes(raw ?? "") ? (raw as PlanSummary["status"]) : undefined;
  return { status: status ?? null, result: await listProductionPlans(status) };
}
