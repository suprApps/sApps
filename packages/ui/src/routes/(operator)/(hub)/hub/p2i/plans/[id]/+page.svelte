<script lang="ts">
  import type { PlanDetail, Result } from "$lib/services/domainApi.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";

  let { data }: { data: { result: Result<PlanDetail> } } = $props();
</script>

<p class="text-sm"><a class="underline" href="/hub/p2i/plans">All production plans</a></p>

{#if !data.result.ok}
  <div class="mt-3"><NotLoaded reason={data.result.reason} /></div>
{:else}
  {@const plan = data.result.data}
  <h1 class="mt-2 text-xl font-semibold">Production plan {plan.planId.slice(0, 8)}</h1>
  <dl class="mt-3 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm" data-testid="plan-detail">
    <dt class="font-medium">Bill of materials</dt>
    <dd><a class="underline" href={`/hub/bom/${encodeURIComponent(plan.bomId)}`}>{plan.bomName ?? "Unknown BOM"}</a>{plan.bomVariant ? ` (${plan.bomVariant})` : ""}</dd>
    <dt class="font-medium">Target</dt>
    <dd>{plan.targetQty} {plan.unit}</dd>
    <dt class="font-medium">Scheduled</dt>
    <dd>{plan.scheduledAt.slice(0, 16).replace("T", " ")}</dd>
    <dt class="font-medium">Status</dt>
    <dd>{plan.status}</dd>
  </dl>
  <div class="mt-4 flex items-center gap-3">
    <button type="button" disabled aria-describedby="execute-note" class="rounded-md bg-slate-400 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed">Execute plan</button>
    <span id="execute-note" class="text-xs">Running a plan from here is not built yet.</span>
  </div>
{/if}
