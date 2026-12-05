<script lang="ts">
  import type { BomSummary, Result } from "$lib/services/domainApi.js";
  import { VARIANT_LABEL } from "$lib/bomLabels.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";

  let { data }: { data: { result: Result<BomSummary[]> } } = $props();
</script>

<h1 class="text-xl font-semibold">Bills of materials</h1>

<div class="mt-4">
  {#if !data.result.ok}
    <NotLoaded reason={data.result.reason} />
  {:else if data.result.data.length === 0}
    <p role="status" class="text-sm">No bills of materials yet.</p>
  {:else}
    <table class="w-full text-left text-sm" data-testid="bom-table">
      <caption class="sr-only">Bills of materials, newest first</caption>
      <thead><tr><th scope="col">Name</th><th scope="col">Kind</th><th scope="col">Version</th><th scope="col">Parts</th></tr></thead>
      <tbody>
        {#each data.result.data as bom (bom.bomId)}
          <tr class="border-t border-slate-200 dark:border-slate-700">
            <td><a class="underline" href={`/hub/bom/${encodeURIComponent(bom.bomId)}`}>{bom.name}</a></td>
            <td>{VARIANT_LABEL[bom.variant]}</td>
            <td>v{bom.version}</td>
            <td>{bom.nodeCount}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</div>
