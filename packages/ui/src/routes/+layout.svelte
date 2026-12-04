<script lang="ts">
  import type { Snippet } from "svelte";
  import { onMount } from "svelte";
  import "../app.css";
  import { installTestHooks } from "$lib/testHooks.js";
  import { offlineQueue } from "$lib/services/offlineQueue.js";
  import { pollHubStatus } from "$lib/services/hubApi.js";

  let { data, children }: { data: { hubConnected: boolean }; children: Snippet } = $props();
  // Only the e2e build (vite build --mode e2e) exposes the stores to Playwright.
  if (import.meta.env.MODE === "e2e") installTestHooks();

  onMount(() => {
    // Actions queued in an earlier visit still count after a reload.
    void offlineQueue().refresh();
    // Keep status and network mode current while a Hub is connected.
    return data.hubConnected ? pollHubStatus() : undefined;
  });
</script>

{@render children()}
