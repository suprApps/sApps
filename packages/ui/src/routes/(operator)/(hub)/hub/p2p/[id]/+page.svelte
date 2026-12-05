<script lang="ts">
  import { invalidate } from "$app/navigation";
  import {
    disputeMatchException, resolveMatchException, type MatchExceptionView, type PoDetail, type Result,
  } from "$lib/services/domainApi.js";
  import {
    EXCEPTION_LABEL, exceptionConflict, exceptionSync, exceptionTitle, MATCH_LABEL, money, STATUS_LABEL,
  } from "$lib/p2pView.js";
  import { openConflict, type AcceptResult } from "$stores/conflict.js";
  import HubName from "$components/HubName.svelte";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";
  import SyncRecord from "$components/SyncRecord.svelte";
  import MatchExceptionAlert from "$components/erp/MatchExceptionAlert.svelte";

  let { data }: { data: { review: boolean; result: Result<PoDetail> } } = $props();
  const day = (iso: string) => iso.slice(0, 10);

  /** Run a decision, then reload the order so every badge shows the new state. */
  const thenReload = (run: () => Promise<AcceptResult>) => async () => {
    const r = await run();
    if (r.ok) await invalidate("app:purchase-order");
    return r;
  };
  function review(e: MatchExceptionView, currency: string) {
    openConflict(exceptionConflict(e, currency, {
      dispute: thenReload(() => disputeMatchException(e.exceptionId)),
      accept: thenReload(() => resolveMatchException(e.exceptionId)),
    }));
  }
  const firstOpen = (po: PoDetail) => po.exceptions.find((e) => e.status === "open");

  let autoOpened = false; // ?review=1 opens the first open mismatch once, not again after each reload
  $effect(() => {
    if (autoOpened || !data.review || !data.result.ok) return;
    const e = firstOpen(data.result.data);
    if (e) {
      autoOpened = true;
      review(e, data.result.data.currency);
    }
  });
</script>

<p class="text-sm"><a class="underline" href="/hub/p2p">All purchase orders</a></p>

<div class="mt-3">
  {#if !data.result.ok}
    <NotLoaded reason={data.result.reason} />
  {:else}
    {@const po = data.result.data}
    <header class="flex flex-wrap items-center gap-3">
      <h1 class="text-xl font-semibold">Purchase order {po.poId.slice(0, 8)}</h1>
      {#if po.sync}
        <SyncRecord status={po.sync} />
      {:else}
        <span class="text-xs">Not sent</span>
      {/if}
    </header>
    <dl class="mt-2 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
      <dt class="font-medium">Supplier</dt><dd><HubName did={po.supplierDid} name={po.supplierName} /></dd>
      <dt class="font-medium">Status</dt><dd data-testid="po-status">{STATUS_LABEL[po.status]}</dd>
      <dt class="font-medium">Total</dt><dd>{money(po.totalMinor, po.currency)}</dd>
      <dt class="font-medium">Created</dt><dd>{day(po.createdAt)}</dd>
    </dl>

    {#if po.openExceptions > 0}
      <div class="mt-4"><MatchExceptionAlert count={po.openExceptions} onreview={() => { const e = firstOpen(po); if (e) review(e, po.currency); }} /></div>
    {/if}

    {#if po.exceptions.length > 0}
      <h2 class="mt-6 text-lg font-semibold">Invoice mismatches</h2>
      <ul class="mt-2 space-y-2" data-testid="exception-list">
        {#each po.exceptions as e (e.exceptionId)}
          <li class="flex flex-wrap items-center gap-3 rounded-md border border-slate-300 px-3 py-2 text-sm dark:border-slate-600" data-testid="exception-item" data-status={e.status}>
            <span class="font-medium">{exceptionTitle(e)}</span>
            <span>Invoice {e.invoiceNumber}</span>
            <span>{EXCEPTION_LABEL[e.status]}{#if e.resolvedAt}, {day(e.resolvedAt)}{/if}</span>
            <SyncRecord status={exceptionSync(e)} subject={exceptionTitle(e)} onResolve={() => review(e, po.currency)} />
          </li>
        {/each}
      </ul>
    {/if}

    <h2 class="mt-6 text-lg font-semibold">Lines</h2>
    <table class="mt-2 w-full text-left text-sm" data-testid="po-lines">
      <caption class="sr-only">Order lines with receipts and invoice match</caption>
      <thead>
        <tr>
          <th scope="col">Item</th><th scope="col">Ordered</th><th scope="col">Unit price</th><th scope="col">Line total</th>
          <th scope="col">Received</th><th scope="col">Invoiced</th><th scope="col">Invoice match</th>
        </tr>
      </thead>
      <tbody>
        {#each po.lines as line (line.lineId)}
          <tr class="border-t border-slate-200 dark:border-slate-700" data-testid="po-line" data-sku={line.sku}>
            <td>{line.sku} {line.description}</td>
            <td>{line.quantity}</td>
            <td>{money(line.unitPriceMinor, po.currency)}</td>
            <td>{money(line.lineTotalMinor, po.currency)}</td>
            <td>{line.received}</td>
            <td>{line.invoiced ?? "–"}</td>
            <td data-match={line.match} class={line.match === "exception" ? "font-semibold text-red-800 dark:text-red-300" : ""}>
              <span aria-hidden="true">{MATCH_LABEL[line.match].icon}</span> {MATCH_LABEL[line.match].text}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>

    <h2 class="mt-6 text-lg font-semibold">Goods received</h2>
    {#if po.grns.length === 0}
      <p class="mt-1 text-sm">Nothing received yet.</p>
    {:else}
      <div class="mt-2 space-y-2" data-testid="grn-history">
        {#each po.grns as grn (grn.grnId)}
          <details class="rounded-md border border-slate-300 px-3 py-2 dark:border-slate-600">
            <summary class="cursor-pointer text-sm font-medium focus-visible:ring-2 focus-visible:ring-blue-600">
              Received {day(grn.receivedAt)}: {grn.lines.length} line{grn.lines.length === 1 ? "" : "s"}
            </summary>
            <ul class="mt-1 text-sm">
              {#each grn.lines as l (l.lineId)}<li>{l.sku}: {l.received}</li>{/each}
            </ul>
            {#if grn.notes}<p class="mt-1 text-sm">Note: {grn.notes}</p>{/if}
          </details>
        {/each}
      </div>
    {/if}

    <h2 class="mt-6 text-lg font-semibold">Supplier invoices</h2>
    {#if po.invoices.length === 0}
      <p class="mt-1 text-sm">No invoice yet.</p>
    {:else}
      <ul class="mt-1 text-sm">
        {#each po.invoices as inv (inv.invoiceId)}<li>{inv.invoiceNumber}, {day(inv.issuedAt)}, {money(inv.totalMinor, po.currency)}</li>{/each}
      </ul>
    {/if}
  {/if}
</div>
