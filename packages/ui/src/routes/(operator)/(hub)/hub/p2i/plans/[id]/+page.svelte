<script lang="ts">
  // TASK-UI-020: a production plan, what a run takes and makes, and the commands that run it.
  // Draft: "Start plan" (draft -> active). Active and ready: "Execute plan" asks once, then takes the
  // parts out of stock and puts the finished goods in (the Hub does it all or nothing).
  import { invalidate } from "$app/navigation";
  import {
    executePlan, startPlan, type PlanDetail, type PlanRequirements, type RequirementProblem, type Result,
  } from "$lib/services/domainApi.js";
  import { readOnly } from "$stores/hub.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";

  let { data }: { data: { result: Result<PlanDetail>; requirements: Result<PlanRequirements> } } = $props();

  let busy = $state(false);
  let confirming = $state(false);
  let message: string | null = $state(null);

  const reload = () => invalidate("app:plan");
  const qty = (n: number) => String(Math.round(n * 1000) / 1000);

  function problemText(p: RequirementProblem): string {
    if (p.kind === "no-output-item") return `${p.sku}: this Hub has no stock item for the finished goods.`;
    if (p.kind === "not-stocked") return `${p.sku}: this Hub has no stock item for this part.`;
    return `${p.sku}: needs ${qty(p.required)}, only ${qty(p.available)} free.`;
  }

  async function start() {
    busy = true;
    const r = await startPlan(data.result.ok ? data.result.data.planId : "");
    busy = false;
    message = r.ok ? "The plan is active." : "The Hub did not start the plan. It may have changed; the page shows it now.";
    await reload();
  }

  async function run() {
    busy = true;
    const r = await executePlan(data.result.ok ? data.result.data.planId : "");
    busy = false;
    confirming = false;
    message = r.ok
      ? `Done. The goods are in stock${r.data.lotId ? ` as lot ${r.data.lotId.slice(0, 8)}` : ""}.`
      : "The Hub did not run the plan. Nothing in stock changed. See what is missing below.";
    await reload();
  }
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
    <dd data-testid="plan-status">{plan.status}</dd>
  </dl>

  {#if message}<p role="status" class="mt-3 text-sm" data-testid="plan-message">{message}</p>{/if}

  {#if data.requirements.ok}
    {@const req = data.requirements.data}
    <section class="mt-5" aria-labelledby="needs-title">
      <h2 id="needs-title" class="font-semibold">What a run takes and makes</h2>
      <p class="mt-1 text-sm">Makes {qty(req.output.quantity)} {req.output.unit} of {req.output.sku}{req.output.lotTracked ? ", as a new lot" : ""}.</p>
      {#if req.components.length === 0}
        <p class="mt-1 text-sm">It takes nothing from stock.</p>
      {:else}
        <table class="mt-2 text-sm" data-testid="plan-needs">
          <thead><tr><th scope="col" class="pr-4 text-left">Part</th><th scope="col" class="pr-4 text-right">Needs</th><th scope="col" class="text-right">Free in stock</th></tr></thead>
          <tbody>
            {#each req.components as c (c.sku)}
              {@const short = c.available < c.required - 1e-9}
              <tr data-sku={c.sku} data-short={short}>
                <td class="pr-4">{c.sku}{c.description ? ` (${c.description})` : ""}</td>
                <td class="pr-4 text-right">{qty(c.required)}{c.unit ? ` ${c.unit}` : ""}</td>
                <td class="text-right">{qty(c.available)}{short ? " (short)" : ""}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
      {#if req.problems.length > 0}
        <div role="alert" class="mt-3 rounded-md border border-amber-700 p-3 text-sm" data-testid="plan-problems">
          <p class="font-medium"><span aria-hidden="true">⚠ </span>This plan cannot run yet.</p>
          <ul class="mt-1 list-disc pl-5">
            {#each req.problems as p (p.kind + p.sku)}<li>{problemText(p)}</li>{/each}
          </ul>
        </div>
      {/if}
    </section>

    <div class="mt-4 flex flex-wrap items-center gap-3">
      {#if req.status === "draft"}
        <button type="button" onclick={start} disabled={busy || $readOnly}
          class="rounded-md bg-slate-800 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-slate-400">Start plan</button>
      {:else if req.status === "active" && !confirming}
        <button type="button" onclick={() => (confirming = true)} disabled={busy || $readOnly || !req.ready} aria-describedby="execute-note"
          class="rounded-md bg-slate-800 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-slate-400">Execute plan</button>
        <span id="execute-note" class="text-xs">
          {req.ready ? "Takes the parts out of stock and puts the finished goods in." : "Fix what is missing above first."}
        </span>
      {:else if req.status === "active"}
        <p class="text-sm" id="confirm-note">This changes stock and cannot be undone here. Run it now?</p>
        <button type="button" onclick={run} disabled={busy} aria-describedby="confirm-note"
          class="rounded-md bg-slate-800 px-4 py-2 text-sm font-medium text-white disabled:bg-slate-400">Yes, run the plan</button>
        <button type="button" onclick={() => (confirming = false)} disabled={busy} class="rounded-md border px-4 py-2 text-sm">Cancel</button>
      {:else}
        <p class="text-sm">This plan is {req.status}. There is nothing more to do.</p>
      {/if}
      {#if $readOnly && (req.status === "draft" || req.status === "active")}
        <span class="text-xs">The Hub is read-only, so plans cannot run.</span>
      {/if}
    </div>
  {:else}
    <div class="mt-4"><NotLoaded reason={data.requirements.reason} /></div>
  {/if}
{/if}
