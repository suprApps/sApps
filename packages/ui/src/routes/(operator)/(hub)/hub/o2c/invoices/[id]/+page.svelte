<script lang="ts">
  import type { CustomerInvoice, Result } from "$lib/services/domainApi.js";
  import { day } from "$lib/o2cView.js";
  import { money } from "$lib/p2pView.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";
  import AmendmentHistory from "$components/erp/AmendmentHistory.svelte";

  let { data }: { data: { result: Result<CustomerInvoice> } } = $props();
</script>

<div>
  {#if !data.result.ok}
    <p class="text-sm"><a class="underline" href="/hub/o2c">All sales</a></p>
    <div class="mt-3"><NotLoaded reason={data.result.reason} /></div>
  {:else}
    {@const inv = data.result.data}
    <p class="text-sm"><a class="underline" href={`/hub/o2c/${encodeURIComponent(inv.orderId)}`}>Back to the {inv.orderVariant === "Lease" ? "lease" : "order"}</a></p>
    <h1 class="mt-3 text-xl font-semibold">Invoice {inv.invoiceNumber}</h1>
    <dl class="mt-2 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
      <dt class="font-medium">{inv.orderVariant === "Lease" ? "Tenant" : "Customer"}</dt><dd>{inv.customerRef}</dd>
      <dt class="font-medium">Status</dt><dd>{inv.status}</dd>
      <dt class="font-medium">Issued</dt><dd>{day(inv.issuedAt)}</dd>
      <dt class="font-medium">Due</dt><dd>{inv.dueAt ? day(inv.dueAt) : "No due date"}</dd>
      <dt class="font-medium">Total</dt><dd data-testid="invoice-total">{money(inv.totalMinor, inv.currency)}</dd>
    </dl>

    <h2 class="mt-6 text-lg font-semibold">Lines</h2>
    <table class="mt-2 w-full text-left text-sm">
      <caption class="sr-only">Invoice lines</caption>
      <thead><tr><th scope="col">Item</th><th scope="col">Quantity</th><th scope="col">Unit price</th><th scope="col">Line total</th></tr></thead>
      <tbody>
        {#each inv.lines as l (l.invoiceLineId)}
          <tr class="border-t border-slate-200 dark:border-slate-700">
            <td>{l.sku} {l.description}</td><td>{l.quantity}</td><td>{money(l.unitPriceMinor, inv.currency)}</td><td>{money(l.lineTotalMinor, inv.currency)}</td>
          </tr>
        {/each}
      </tbody>
    </table>

    <div class="mt-6"><AmendmentHistory amendments={inv.amendments} currency={inv.currency} /></div>
  {/if}
</div>
