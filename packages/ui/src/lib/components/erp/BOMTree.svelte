<script lang="ts">
  // A costed BOM tree (design.md <BOMTree>). The variant decides the label and the headline figure:
  // Standard: total cost; Recipe: portion cost (not the raw total); Job Card: labour time.
  import type { BomView } from "$lib/services/domainApi.js";
  import { VARIANT_LABEL, headline } from "$lib/bomLabels.js";
  import BOMNode from "./BOMNode.svelte";

  let { bom }: { bom: BomView } = $props();
  const top = $derived(headline(bom));
</script>

<section aria-labelledby="bom-title" data-testid="bom-tree">
  <p class="text-xs font-semibold uppercase tracking-wide" data-testid="variant-label">{VARIANT_LABEL[bom.variant]}</p>
  <h1 id="bom-title" class="text-xl font-semibold">{bom.name} <span class="text-sm font-normal">v{bom.version}</span></h1>
  <p class="mt-1 text-sm"><span class="font-medium">{top.label}:</span> <span data-testid={top.testId}>{top.value}</span></p>
  {#if bom.unpricedComponents.length > 0}
    <p role="note" class="mt-2 rounded border border-amber-600 bg-amber-50 px-2 py-1 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-100">
      <span aria-hidden="true">?</span> No price yet for {bom.unpricedComponents.join(", ")}: the figure above leaves them out.
    </p>
  {/if}
  <div class="-ml-4 mt-3 text-sm"><BOMNode node={bom.tree} open hideCost={bom.variant !== "Standard"} /></div>
</section>
