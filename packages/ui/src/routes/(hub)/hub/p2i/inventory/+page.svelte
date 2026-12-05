<script lang="ts">
  import { INVENTORY_REASONS, type InventoryLog, type Result } from "$lib/services/domainApi.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";
  import SyncRecord from "$components/SyncRecord.svelte";
  import LotDrawer from "$components/p2i/LotDrawer.svelte";

  let { data }: { data: { form: Record<string, string>; result: Result<InventoryLog> } } = $props();
  let openLot: string | null = $state(null);
</script>

<div class="flex items-center gap-3">
  <h1 class="text-xl font-semibold">Inventory log</h1>
  {#if data.result.ok}
    <SyncRecord status={data.result.data.pendingChanges > 0 ? "pending" : "synced"} detail={data.result.data.pendingChanges > 0 ? `${data.result.data.pendingChanges} changes not sent yet` : undefined} />
  {/if}
</div>

<form method="GET" class="mt-3 flex flex-wrap items-end gap-3 text-sm" aria-label="Filter the inventory log">
  <label class="flex flex-col">Product (SKU)<input name="sku" value={data.form.sku} maxlength="100" class="rounded border border-slate-400 px-2 py-1 text-slate-900" /></label>
  <label class="flex flex-col">Lot<input name="lot" value={data.form.lot} class="rounded border border-slate-400 px-2 py-1 text-slate-900" /></label>
  <label class="flex flex-col">Reason
    <select name="reason" class="rounded border border-slate-400 px-2 py-1 text-slate-900">
      <option value="">any</option>
      {#each INVENTORY_REASONS as r (r)}<option value={r} selected={data.form.reason === r}>{r}</option>{/each}
    </select>
  </label>
  <label class="flex flex-col">From<input type="date" name="from" value={data.form.from} class="rounded border border-slate-400 px-2 py-1 text-slate-900" /></label>
  <label class="flex flex-col">To<input type="date" name="to" value={data.form.to} class="rounded border border-slate-400 px-2 py-1 text-slate-900" /></label>
  <button type="submit" class="rounded-md bg-blue-700 px-4 py-1.5 font-medium text-white hover:bg-blue-800 focus-visible:ring-2 focus-visible:ring-blue-600">Filter</button>
  <a href="/hub/p2i/inventory" class="underline">Clear</a>
</form>

<div class="mt-4">
  {#if !data.result.ok}
    <NotLoaded reason={data.result.reason} />
  {:else if data.result.data.entries.length === 0}
    <p role="status" class="text-sm">No inventory changes match.</p>
  {:else}
    {@const log = data.result.data}
    <table class="w-full text-left text-sm" data-testid="inventory-table">
      <caption class="sr-only">Inventory changes, newest first</caption>
      <thead>
        <tr>
          <th scope="col">When</th><th scope="col">Product</th><th scope="col">Change</th><th scope="col">Reason</th>
          {#if log.lotTracking}<th scope="col" data-testid="lot-column">Lot</th>{/if}
          <th scope="col">Source</th>
        </tr>
      </thead>
      <tbody>
        {#each log.entries as e (e.id)}
          <tr class="border-t border-slate-200 dark:border-slate-700">
            <td>{e.createdAt.slice(0, 16).replace("T", " ")}</td>
            <td>{e.sku} <span class="text-xs">{e.description}</span></td>
            <td>{e.qty > 0 ? "+" : ""}{e.qty} {e.unit}</td>
            <td>{e.reason}</td>
            {#if log.lotTracking}
              <td>
                {#if e.lotId}
                  <button type="button" class="underline focus-visible:ring-2 focus-visible:ring-blue-600" onclick={() => (openLot = e.lotId)}>{e.lotId.slice(0, 8)}</button>
                {:else}—{/if}
              </td>
            {/if}
            <td>{e.sourceRef ?? "—"}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</div>

{#if openLot}
  <LotDrawer lotId={openLot} onclose={() => (openLot = null)} />
{/if}
