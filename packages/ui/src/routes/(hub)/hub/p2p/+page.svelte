<script lang="ts">
  import { PO_STATUSES, type PoStatus, type PoSummary, type Result } from "$lib/services/domainApi.js";
  import {
    ageDays, money, sortHref, sortPurchaseOrders, SORT_LABEL, STATUS_LABEL, type PoSort, type SortKey,
  } from "$lib/p2pView.js";
  import HubName from "$components/HubName.svelte";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";
  import SyncRecord from "$components/SyncRecord.svelte";

  let { data }: { data: { status: PoStatus | null; sort: PoSort; now: number; result: Result<PoSummary[]> } } = $props();
  const rows = $derived(data.result.ok ? sortPurchaseOrders(data.result.data, data.sort) : []);
  const columns: SortKey[] = ["supplier", "value", "age", "status"];
  const ariaSort = (key: SortKey) => (data.sort.key === key ? (data.sort.dir === "asc" ? "ascending" : "descending") : "none");
</script>

<h1 class="text-xl font-semibold">Purchase orders</h1>

<ul class="mt-3 flex flex-wrap gap-2" aria-label="Filter by status">
  {#each [null, ...PO_STATUSES] as s (s ?? "all")}
    <li>
      <a
        href={s ? `/hub/p2p?status=${s}` : "/hub/p2p"}
        aria-current={data.status === s ? "true" : undefined}
        class="inline-block rounded-full border border-slate-400 px-3 py-1 text-xs aria-[current=true]:border-blue-700 aria-[current=true]:bg-blue-700 aria-[current=true]:text-white focus-visible:ring-2 focus-visible:ring-blue-600"
      >{s ? STATUS_LABEL[s] : "All"}</a>
    </li>
  {/each}
</ul>

<div class="mt-4">
  {#if !data.result.ok}
    <NotLoaded reason={data.result.reason} />
  {:else if rows.length === 0}
    <p role="status" class="text-sm">No purchase orders{data.status ? ` with status ${STATUS_LABEL[data.status]}` : ""}.</p>
  {:else}
    <table class="w-full text-left text-sm" data-testid="po-table">
      <caption class="sr-only">Purchase orders, sorted by {SORT_LABEL[data.sort.key]} {data.sort.dir === "asc" ? "ascending" : "descending"}</caption>
      <thead>
        <tr>
          <th scope="col">Order</th>
          {#each columns as key (key)}
            <th scope="col" aria-sort={ariaSort(key)}>
              <a class="underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-blue-600" href={sortHref(data.sort, key, data.status)} data-testid={`sort-${key}`}>
                {SORT_LABEL[key]}{#if data.sort.key === key}<span aria-hidden="true">{data.sort.dir === "asc" ? " ▲" : " ▼"}</span>{/if}
              </a>
            </th>
          {/each}
          <th scope="col">Sync</th>
        </tr>
      </thead>
      <tbody>
        {#each rows as po (po.poId)}
          <tr class="border-t border-slate-200 dark:border-slate-700" data-testid="po-row" data-po={po.poId}>
            <td><a class="underline" href={`/hub/p2p/${encodeURIComponent(po.poId)}`}>{po.poId.slice(0, 8)}</a></td>
            <td><HubName did={po.supplierDid} name={po.supplierName} /></td>
            <td data-testid="po-value">{money(po.totalMinor, po.currency)}</td>
            <td>{ageDays(po.createdAt, data.now)} d</td>
            <td>{STATUS_LABEL[po.status]}</td>
            <td>
              {#if po.sync}
                <SyncRecord status={po.sync} detail={po.openExceptions > 0 ? `${po.openExceptions} invoice mismatch${po.openExceptions === 1 ? "" : "es"}` : undefined} />
                {#if po.sync === "conflict"}
                  <a class="ml-1 text-xs underline" href={`/hub/p2p/${encodeURIComponent(po.poId)}?review=1`}>Review<span class="sr-only"> order {po.poId.slice(0, 8)}</span></a>
                {/if}
              {:else}
                <span class="text-xs">Not sent</span>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</div>
