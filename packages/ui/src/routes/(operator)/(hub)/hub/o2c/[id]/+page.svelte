<script lang="ts">
  import { invalidate } from "$app/navigation";
  import { acceptGuestOrder, declineGuestOrder, type Result, type SalesOrderDetail } from "$lib/services/domainApi.js";
  import { day, SALES_STATUS_LABEL, type SalesLayout } from "$lib/o2cView.js";
  import { money } from "$lib/p2pView.js";
  import { readOnly } from "$stores/hub.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";

  let { data }: { data: { layout: SalesLayout; result: Result<SalesOrderDetail> } } = $props();
  let reason = $state("");
  let busy = $state(false);
  let message: string | null = $state(null);
  const DECISION = { waiting: "… Waiting for you", accepted: "✓ Accepted", declined: "✕ Declined" } as const;

  async function decide(orderId: string, accept: boolean) {
    busy = true;
    const r = accept ? await acceptGuestOrder(orderId) : await declineGuestOrder(orderId, reason.trim());
    busy = false;
    message = r.ok ? (accept ? "Accepted. The guest will see it on their order page." : "Declined. The guest will see it with your reason.") : "The Hub did not save this. The order may already be decided.";
    if (r.ok) await invalidate("app:sales-order");
  }
</script>

<p class="text-sm"><a class="underline" href="/hub/o2c">All {data.layout.title.toLowerCase()}</a></p>

<div class="mt-3">
  {#if !data.result.ok}
    <NotLoaded reason={data.result.reason} />
  {:else}
    {@const o = data.result.data}
    <h1 class="text-xl font-semibold">{o.variant === "Lease" ? "Lease" : "Sales order"} {o.orderId.slice(0, 8)}</h1>
    <dl class="mt-2 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm" data-testid="order-fields">
      <dt class="font-medium">{o.variant === "Lease" ? "Tenant" : "Customer"}</dt><dd>{o.customerRef}</dd>
      {#if o.guest}
        <dt class="font-medium">Guest</dt><dd data-testid="guest-contact">{o.guest.guestName}, {o.guest.guestPhone}</dd>
        {#if o.guest.note}<dt class="font-medium">Guest note</dt><dd>{o.guest.note}</dd>{/if}
        <dt class="font-medium">Your answer</dt>
        <dd data-testid="guest-decision" data-decision={o.guest.decision}>
          {DECISION[o.guest.decision]}{#if o.guest.declineReason}: {o.guest.declineReason}{/if}
        </dd>
      {/if}
      <dt class="font-medium">Status</dt><dd>{SALES_STATUS_LABEL[o.status]}</dd>
      {#if o.lease}
        <dt class="font-medium">Lease Start</dt><dd>{o.lease.leaseStartDate}</dd>
        <dt class="font-medium">Lease End</dt><dd>{o.lease.leaseEndDate}</dd>
        <dt class="font-medium">Monthly Rent</dt><dd>{money(o.lease.monthlyRentZAR, "ZAR")}</dd>
      {:else}
        <dt class="font-medium">Total</dt><dd>{money(o.totalMinor, o.currency)}</dd>
      {/if}
      <dt class="font-medium">Created</dt><dd>{day(o.createdAt)}</dd>
    </dl>

    {#if message}<p role="status" class="mt-3 text-sm" data-testid="decision-message">{message}</p>{/if}
    {#if o.guest?.decision === "waiting"}
      <section class="mt-4 max-w-md rounded-md border border-amber-600 p-3" aria-labelledby="decide-title" data-testid="guest-decide">
        <h2 id="decide-title" class="font-semibold">Accept this guest order?</h2>
        <p class="mt-1 text-sm">The guest sees your answer on their order page.</p>
        <div class="mt-2 flex flex-wrap items-end gap-2">
          <button type="button" class="rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white disabled:bg-slate-500 focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2" disabled={busy || $readOnly} onclick={() => decide(o.orderId, true)}>Accept order</button>
          <label class="text-sm">Reason, if you decline (optional)
            <input class="mt-1 block w-64 rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={reason} maxlength="200" disabled={busy || $readOnly} />
          </label>
          <button type="button" class="rounded-md border-2 border-red-700 px-4 py-2 text-sm font-medium text-red-800 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-blue-600 dark:text-red-200" disabled={busy || $readOnly} onclick={() => decide(o.orderId, false)}>Decline order</button>
        </div>
      </section>
    {/if}

    {#if o.variant !== "Lease"}
      <h2 class="mt-6 text-lg font-semibold">Lines</h2>
      <table class="mt-2 w-full text-left text-sm" data-testid="order-lines">
        <caption class="sr-only">Order lines and how much has been dispatched</caption>
        <thead><tr><th scope="col">Item</th><th scope="col">Ordered</th><th scope="col">Unit price</th><th scope="col">Line total</th><th scope="col">Dispatched</th></tr></thead>
        <tbody>
          {#each o.lines as l (l.lineId)}
            <tr class="border-t border-slate-200 dark:border-slate-700">
              <td>{l.sku} {l.description}</td><td>{l.quantity}</td><td>{money(l.unitPriceMinor, o.currency)}</td>
              <td>{money(l.lineTotalMinor, o.currency)}</td><td>{l.dispatched}</td>
            </tr>
          {/each}
        </tbody>
      </table>

      <h2 class="mt-6 text-lg font-semibold">Dispatches</h2>
      {#if o.dispatches.length === 0}
        <p class="mt-1 text-sm">Nothing dispatched yet.</p>
      {:else}
        <div class="mt-2 space-y-2">
          {#each o.dispatches as d (d.dispatchId)}
            <details class="rounded-md border border-slate-300 px-3 py-2 dark:border-slate-600">
              <summary class="cursor-pointer text-sm font-medium focus-visible:ring-2 focus-visible:ring-blue-600">Dispatched {day(d.dispatchedAt)}: {d.lines.length} line{d.lines.length === 1 ? "" : "s"}</summary>
              <ul class="mt-1 text-sm">{#each d.lines as l (l.lineId)}<li>{l.sku}: {l.quantity}</li>{/each}</ul>
              {#if d.shipmentId}<p class="mt-1 text-sm">Shipment {d.shipmentId.slice(0, 8)}</p>{/if}
            </details>
          {/each}
        </div>
      {/if}
    {/if}

    <h2 class="mt-6 text-lg font-semibold">Invoices</h2>
    {#if o.invoices.length === 0}
      <p class="mt-1 text-sm">No invoice yet.</p>
    {:else}
      <ul class="mt-1 text-sm" data-testid="order-invoices">
        {#each o.invoices as inv (inv.invoiceId)}
          <li>
            <a class="underline" href={`/hub/o2c/invoices/${encodeURIComponent(inv.invoiceId)}`}>{inv.invoiceNumber}</a>,
            {day(inv.issuedAt)}, {money(inv.totalMinor, o.currency)}, {inv.status}{#if inv.amendmentCount > 0}, changed {inv.amendmentCount} time{inv.amendmentCount === 1 ? "" : "s"}{/if}
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</div>
