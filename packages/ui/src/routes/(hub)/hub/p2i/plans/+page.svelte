<script lang="ts">
  import { PLAN_STATUSES, type PlanSummary, type Result } from "$lib/services/domainApi.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";

  let { data }: { data: { status: PlanSummary["status"] | null; result: Result<PlanSummary[]> } } = $props();
  const day = (iso: string) => iso.slice(0, 10);
</script>

<h1 class="text-xl font-semibold">Production plans</h1>

<ul class="mt-3 flex flex-wrap gap-2" aria-label="Filter by status">
  {#each [null, ...PLAN_STATUSES] as s (s ?? "all")}
    <li>
      <a
        href={s ? `/hub/p2i/plans?status=${s}` : "/hub/p2i/plans"}
        aria-current={data.status === s ? "true" : undefined}
        class="inline-block rounded-full border border-slate-400 px-3 py-1 text-xs aria-[current=true]:border-blue-700 aria-[current=true]:bg-blue-700 aria-[current=true]:text-white focus-visible:ring-2 focus-visible:ring-blue-600"
      >{s ?? "all"}</a>
    </li>
  {/each}
</ul>

<div class="mt-4">
  {#if !data.result.ok}
    <NotLoaded reason={data.result.reason} />
  {:else if data.result.data.length === 0}
    <p role="status" class="text-sm">No production plans{data.status ? ` with status ${data.status}` : ""}.</p>
  {:else}
    <table class="w-full text-left text-sm" data-testid="plans-table">
      <caption class="sr-only">Production plans</caption>
      <thead>
        <tr><th scope="col">Plan</th><th scope="col">Bill of materials</th><th scope="col">Target</th><th scope="col">Scheduled</th><th scope="col">Status</th></tr>
      </thead>
      <tbody>
        {#each data.result.data as plan (plan.planId)}
          <tr class="border-t border-slate-200 dark:border-slate-700">
            <td><a class="underline" href={`/hub/p2i/plans/${encodeURIComponent(plan.planId)}`}>{plan.planId.slice(0, 8)}</a></td>
            <td>{plan.bomName ?? "Unknown BOM"}</td>
            <td>{plan.targetQty} {plan.unit}</td>
            <td>{day(plan.scheduledAt)}</td>
            <td>{plan.status}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</div>
