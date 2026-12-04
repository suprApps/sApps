<script lang="ts">
  import type { Snippet } from "svelte";
  import { onMount } from "svelte";
  import "../app.css";
  import { installTestHooks } from "$lib/testHooks.js";
  import { offlineQueue } from "$lib/services/offlineQueue.js";

  let { children }: { children: Snippet } = $props();
  // Only the e2e build (vite build --mode e2e) exposes the stores to Playwright.
  if (import.meta.env.MODE === "e2e") installTestHooks();

  // Actions queued in an earlier visit still count after a reload.
  onMount(() => {
    void offlineQueue().refresh();
  });
</script>

{@render children()}
