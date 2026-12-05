<script lang="ts">
  // Every manual change to an invoice (REQ-UI-O2C-003): when, which line, what changed, old and new
  // value, why, and who. Oldest first, as the Hub's append-only audit log stores them.
  import type { Amendment } from "$lib/services/domainApi.js";
  import { amendmentValues, day } from "$lib/o2cView.js";

  let { amendments, currency }: { amendments: Amendment[]; currency: string } = $props();
</script>

<section aria-labelledby="amendments-title" class="rounded-md border border-slate-300 p-3 dark:border-slate-600" data-testid="amendment-history">
  <h2 id="amendments-title" class="text-lg font-semibold">Amendment history</h2>
  {#if amendments.length === 0}
    <p class="mt-1 text-sm">No changes since the invoice was issued.</p>
  {:else}
    <table class="mt-2 w-full text-left text-sm">
      <caption class="sr-only">Changes to this invoice, oldest first</caption>
      <thead>
        <tr><th scope="col">Date</th><th scope="col">Line</th><th scope="col">Changed</th><th scope="col">Old</th><th scope="col">New</th><th scope="col">Reason</th><th scope="col">By</th></tr>
      </thead>
      <tbody>
        {#each amendments as a (a.amendmentId)}
          {@const v = amendmentValues(a, currency)}
          <tr class="border-t border-slate-200 align-top dark:border-slate-700" data-testid="amendment-row">
            <td>{day(a.amendedAt)}</td>
            <td>{a.sku}</td>
            <td>{v.field}</td>
            <td class="line-through">{v.from}</td>
            <td class="font-medium">{v.to}</td>
            <td>{a.reason}</td>
            <td>{a.amendedBy}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</section>
