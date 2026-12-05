<script lang="ts">
  import type { CustodyTimeline as Timeline, Result } from "$lib/services/domainApi.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";
  import SyncRecord from "$components/SyncRecord.svelte";
  import CustodyTimeline from "$components/erp/CustodyTimeline.svelte";

  let { data }: { data: { result: Result<Timeline> } } = $props();
</script>

<p class="text-sm"><a class="underline" href="/hub/supply-chain">All shipments</a></p>

<div class="mt-3">
  {#if !data.result.ok}
    <NotLoaded reason={data.result.reason} />
  {:else}
    {@const t = data.result.data}
    <header class="flex flex-wrap items-center gap-3">
      <h1 class="text-xl font-semibold">Shipment {t.shipmentId.slice(0, 8)}</h1>
      <SyncRecord status={t.sync} detail={t.pendingCount > 0 ? `${t.pendingCount} event${t.pendingCount === 1 ? "" : "s"} waiting` : undefined} />
    </header>
    <p class="mt-1 text-sm">{t.eventCount} event{t.eventCount === 1 ? "" : "s"} in the chain{#if t.pendingCount > 0}, {t.pendingCount} arrived early{/if}.</p>
    <div class="mt-4"><CustodyTimeline timeline={t} /></div>
  {/if}
</div>
