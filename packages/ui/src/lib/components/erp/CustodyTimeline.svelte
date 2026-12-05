<script lang="ts">
  // Chain of custody as a vertical stepper (REQ-UI-SC-001/002): each event in sequence order with the
  // Hub, what happened and when; a missing number shows "Waiting for event #N" at its place; an event
  // that arrived early is shown at its number and marked as not in the chain yet. Words, not colour alone.
  import type { CustodyTimeline } from "$lib/services/domainApi.js";
  import { EVENT_LABEL, gapLabel, hubLabel, when } from "$lib/supplyChainView.js";

  let { timeline }: { timeline: CustodyTimeline } = $props();
</script>

<ol class="relative ml-3 border-l-2 border-slate-300 dark:border-slate-600" aria-label="Chain of custody" data-testid="custody-timeline">
  {#each timeline.steps as step, i (step.kind === "gap" ? `gap-${step.from}` : `e-${step.sequenceNumber}`)}
    {#if step.kind === "gap"}
      <li class="mb-4 ml-5" data-testid="custody-gap" data-position={i} data-seq={step.from}>
        <span class="absolute -left-[9px] mt-1 h-4 w-4 rounded-full border-2 border-dashed border-amber-600 bg-white dark:bg-slate-900" aria-hidden="true"></span>
        <p class="rounded-md border border-dashed border-amber-600 px-3 py-2 text-sm font-medium text-amber-900 dark:text-amber-200">
          <span aria-hidden="true">… </span>{gapLabel(step)}
        </p>
      </li>
    {:else}
      <li class="mb-4 ml-5" data-testid="custody-event" data-position={i} data-seq={step.sequenceNumber} data-in-chain={step.inChain}>
        <span
          class={["absolute -left-[9px] mt-1 h-4 w-4 rounded-full border-2 bg-white dark:bg-slate-900", step.eventKind === "exception" ? "border-red-700" : step.inChain ? "border-green-700" : "border-amber-600"]}
          aria-hidden="true"
        ></span>
        <p class="text-sm font-semibold">
          #{step.sequenceNumber} {EVENT_LABEL[step.eventKind]}{#if step.eventKind === "exception"} <span aria-hidden="true">!</span>{/if}
        </p>
        <p class="text-sm">
          {when(step.occurredAt)}, reported by <span title={step.reportedBy.did}>{hubLabel(step.reportedBy)}</span>,
          going to <span title={step.goingTo.did}>{hubLabel(step.goingTo)}</span>{#if step.location}, at {step.location}{/if}
        </p>
        {#if !step.inChain}
          <p class="text-xs text-amber-900 dark:text-amber-200">Arrived early: waits for the missing event before it joins the chain.</p>
        {/if}
      </li>
    {/if}
  {/each}
</ol>
