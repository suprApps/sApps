<script lang="ts">
  // Shared by both sides: only the styles. Hub start-up lives in (operator)/+layout; the consumer
  // side, (consumer)/+layout, must not load it (see tools/consumerBoundary.ts).
  import type { Snippet } from "svelte";
  import "../app.css";

  let { children }: { children: Snippet } = $props();
</script>

{@render children()}
