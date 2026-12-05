<script lang="ts">
  // Lot detail in a side panel (a modal <dialog>: focus stays inside, Esc closes).
  import { onMount } from "svelte";
  import { getLot, type LotView, type Result } from "$lib/services/domainApi.js";
  import NotLoaded from "./NotLoaded.svelte";

  let { lotId, onclose }: { lotId: string; onclose: () => void } = $props();
  let dialog: HTMLDialogElement;
  let result: Result<LotView> | null = $state(null);

  onMount(() => {
    dialog.showModal();
    void getLot(lotId).then((r) => (result = r));
  });
</script>

<dialog
  bind:this={dialog}
  onclose={onclose}
  aria-labelledby="lot-title"
  class="ml-auto mr-0 h-full max-h-none w-full max-w-sm bg-white p-4 text-slate-900 dark:bg-slate-900 dark:text-slate-100"
  data-testid="lot-drawer"
>
  <h2 id="lot-title" class="text-lg font-semibold">Lot {lotId.slice(0, 8)}</h2>
  {#if result === null}
    <p role="status" class="mt-3 text-sm">Loading the lot…</p>
  {:else if !result.ok}
    <div class="mt-3"><NotLoaded reason={result.reason} /></div>
  {:else}
    <dl class="mt-3 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
      <dt class="font-medium">Product</dt><dd>{result.data.sku} {result.data.description}</dd>
      <dt class="font-medium">Quantity</dt><dd>{result.data.quantity} {result.data.unit}</dd>
      <dt class="font-medium">Made</dt><dd>{result.data.producedAt.slice(0, 10)}</dd>
      <dt class="font-medium">Expires</dt><dd>{result.data.expiresAt?.slice(0, 10) ?? "No expiry"}</dd>
    </dl>
  {/if}
  <button type="button" class="mt-4 rounded-md border border-slate-400 px-3 py-1 text-sm focus-visible:ring-2 focus-visible:ring-blue-600" onclick={() => dialog.close()}>Close</button>
</dialog>
