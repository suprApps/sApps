<script lang="ts">
  import { SALES_ORDER_STATUSES, type InboundDispute, type Result, type SalesOrderStatus, type SalesOrderSummary } from "$lib/services/domainApi.js";
  import { day, SALES_STATUS_LABEL, type SalesLayout } from "$lib/o2cView.js";
  import { money } from "$lib/p2pView.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";
  import HubName from "$components/HubName.svelte";

  let { data }: { data: { layout: SalesLayout; status: SalesOrderStatus | null; result: Result<SalesOrderSummary[]>; disputes: Result<InboundDispute[]> } } = $props();
  const href = (o: SalesOrderSummary) => `/hub/o2c/${encodeURIComponent(o.orderId)}`;
  // Prices travel in minor units (cents); quantities as they are.
  const figure = (d: InboundDispute, v: number) => (d.field === "price" ? money(v, d.currency) : String(v));
</script>

<h1 class="text-xl font-semibold">{data.layout.title}</h1>

{#if data.disputes.ok && data.disputes.data.length > 0}
  <section class="mt-3 rounded-md border-2 border-amber-700 p-3" aria-labelledby="disputes-title" data-testid="inbound-disputes">
    <h2 id="disputes-title" class="font-semibold"><span aria-hidden="true">⚠ </span>Disputed by customers ({data.disputes.data.length})</h2>
    <p class="mt-1 text-xs">These customers kept their own figures on one of your invoices. Send a corrected invoice to settle it.</p>
    <table class="mt-2 w-full text-left text-sm">
      <caption class="sr-only">Invoice lines customers disputed, newest first</caption>
      <thead><tr><th scope="col">Customer</th><th scope="col">Invoice</th><th scope="col">Product</th><th scope="col">What</th><th scope="col">Ordered</th><th scope="col">Received</th><th scope="col">Invoiced</th><th scope="col">Disputed</th></tr></thead>
      <tbody>
        {#each data.disputes.data as d (d.buyerDid + d.disputeId)}
          <tr class="border-t border-slate-200 dark:border-slate-700" data-testid="dispute-row">
            <td><HubName did={d.buyerDid} name={d.buyerName} /></td>
            <td>{d.invoiceNumber}</td>
            <td>{d.sku}</td>
            <td>{d.field === "price" ? "Unit price" : "Quantity"}</td>
            <td>{figure(d, d.poValue)}</td>
            <td>{figure(d, d.grnValue)}</td>
            <td>{figure(d, d.invoiceValue)}</td>
            <td>{day(d.disputedAt)}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </section>
{/if}

<ul class="mt-3 flex flex-wrap gap-2" aria-label="Filter by status">
  {#each [null, ...SALES_ORDER_STATUSES] as s (s ?? "all")}
    <li>
      <a
        href={s ? `/hub/o2c?status=${s}` : "/hub/o2c"}
        aria-current={data.status === s ? "true" : undefined}
        class="inline-block rounded-full border border-slate-400 px-3 py-1 text-xs aria-[current=true]:border-blue-700 aria-[current=true]:bg-blue-700 aria-[current=true]:text-white focus-visible:ring-2 focus-visible:ring-blue-600"
      >{s ? SALES_STATUS_LABEL[s] : "All"}</a>
    </li>
  {/each}
</ul>

<div class="mt-4">
  {#if !data.result.ok}
    <NotLoaded reason={data.result.reason} />
  {:else if data.result.data.length === 0}
    <p role="status" class="text-sm">No {data.layout.title.toLowerCase()}{data.status ? ` with status ${SALES_STATUS_LABEL[data.status]}` : ""}.</p>
  {:else}
    <table class="w-full text-left text-sm" data-testid="sales-table">
      <caption class="sr-only">{data.layout.title}, newest first</caption>
      <thead>
        {#if data.layout.lease}
          <tr><th scope="col">Lease</th><th scope="col">Tenant</th><th scope="col">Lease Start</th><th scope="col">Lease End</th><th scope="col">Monthly Rent</th><th scope="col">Status</th></tr>
        {:else}
          <tr><th scope="col">Order</th><th scope="col">Customer</th><th scope="col">Lines</th><th scope="col">Value</th><th scope="col">Created</th><th scope="col">Status</th></tr>
        {/if}
      </thead>
      <tbody>
        {#each data.result.data as o (o.orderId)}
          <tr class="border-t border-slate-200 dark:border-slate-700" data-testid="sales-row">
            <td><a class="underline" href={href(o)}>{o.orderId.slice(0, 8)}</a></td>
            <td>{o.customerRef}</td>
            {#if data.layout.lease}
              <td>{o.lease ? o.lease.leaseStartDate : "–"}</td>
              <td>{o.lease ? o.lease.leaseEndDate : "–"}</td>
              <td>{o.lease ? money(o.lease.monthlyRentZAR, "ZAR") : "–"}</td>
            {:else}
              <td>{o.lineCount}</td>
              <td>{money(o.totalMinor, o.currency)}</td>
              <td>{day(o.createdAt)}</td>
            {/if}
            <td>{SALES_STATUS_LABEL[o.status]}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</div>
