<script lang="ts">
  import type { Snippet } from "svelte";
  import VerticalGate from "$lib/guards/VerticalGate.svelte";

  let { children }: { children: Snippet } = $props();
</script>

<VerticalGate module="P2P">
  {@render children()}
</VerticalGate>
