<script lang="ts">
  import type { BomView, Result } from "$lib/services/domainApi.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";
  import BOMTree from "$components/erp/BOMTree.svelte";

  let { data }: { data: { result: Result<BomView> } } = $props();
</script>

<p class="text-sm"><a class="underline" href="/hub/bom">All bills of materials</a></p>

<div class="mt-3">
  {#if !data.result.ok}
    <NotLoaded reason={data.result.reason} />
  {:else}
    <BOMTree bom={data.result.data} />
  {/if}
</div>
