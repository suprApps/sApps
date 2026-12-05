<script lang="ts">
  import type { Result, ShipmentSummary } from "$lib/services/domainApi.js";
  import { EVENT_LABEL, when } from "$lib/supplyChainView.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";
  import SyncRecord from "$components/SyncRecord.svelte";

  let { data }: { data: { result: Result<ShipmentSummary[]> } } = $props();
</script>

<h1 class="text-xl font-semibold">Shipments</h1>

<div class="mt-4">
  {#if !data.result.ok}
    <NotLoaded reason={data.result.reason} />
  {:else if data.result.data.length === 0}
    <p role="status" class="text-sm">No shipments yet.</p>
  {:else}
    <table class="w-full text-left text-sm" data-testid="shipment-table">
      <caption class="sr-only">Shipments, latest activity first</caption>
      <thead><tr><th scope="col">Shipment</th><th scope="col">Dispatched</th><th scope="col">Latest</th><th scope="col">Events</th><th scope="col">Sync</th></tr></thead>
      <tbody>
        {#each data.result.data as s (s.shipmentId)}
          <tr class="border-t border-slate-200 dark:border-slate-700" data-testid="shipment-row">
            <td><a class="underline" href={`/hub/supply-chain/${encodeURIComponent(s.shipmentId)}`}>{s.shipmentId.slice(0, 8)}</a></td>
            <td>{s.dispatchedAt ? when(s.dispatchedAt) : "Not yet known"}</td>
            <td>{s.latestKind ? `${EVENT_LABEL[s.latestKind]}, ${when(s.latestAt ?? "")}` : "–"}</td>
            <td>{s.eventCount}{#if s.pendingCount > 0} (+{s.pendingCount} early){/if}</td>
            <td><SyncRecord status={s.sync} detail={s.waitingFor ? `waiting for event #${s.waitingFor}` : undefined} /></td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</div>
