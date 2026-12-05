<script lang="ts">
  import type { Snippet } from "svelte";
  import VerticalGate from "$lib/guards/VerticalGate.svelte";

  let { children }: { children: Snippet } = $props();
</script>

<VerticalGate module="P2I">
  <nav aria-label="Plan to inventory" class="mb-4 flex gap-2 text-sm">
    <a class="rounded-md px-3 py-1 underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-blue-600" href="/hub/p2i/plans">Production plans</a>
    <a class="rounded-md px-3 py-1 underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-blue-600" href="/hub/p2i/inventory">Inventory log</a>
  </nav>
  {@render children()}
</VerticalGate>
