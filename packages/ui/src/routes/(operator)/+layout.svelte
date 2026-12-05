<script lang="ts">
  // Operator side: e2e hooks, the offline queue count, and the Hub's live events.
  import type { Snippet } from "svelte";
  import { onMount } from "svelte";
  import { installTestHooks } from "$lib/testHooks.js";
  import { offlineQueue } from "$lib/services/offlineQueue.js";
  import { invalidateAll } from "$app/navigation";
  import { startHubEvents } from "$lib/services/hubApi.js";

  let { data, children }: { data: { hubConnected: boolean }; children: Snippet } = $props();
  // Only the e2e build (vite build --mode e2e) exposes the stores to Playwright.
  if (import.meta.env.MODE === "e2e") installTestHooks();

  onMount(() => {
    // Actions queued in an earlier visit still count after a reload.
    void offlineQueue().refresh();
    // Keep status, network mode and the queue current from the Hub's live events (polled while the
    // stream is down). A B2B message that changed a module's data reloads the page data, at most
    // once every half second.
    if (!data.hubConnected) return undefined;
    let pending: ReturnType<typeof setTimeout> | null = null;
    const stop = startHubEvents(() => {
      pending ??= setTimeout(() => {
        pending = null;
        void invalidateAll();
      }, 500);
    });
    return () => {
      stop();
      if (pending) clearTimeout(pending);
    };
  });
</script>

{@render children()}
