<script lang="ts">
  // What is waiting to be sent: outbound B2B messages plus actions taken offline. Hidden when nothing is.
  import { queuedCount } from "$stores/hub.js";
  import { pendingActions } from "$lib/services/offlineQueue.js";

  const total = $derived($queuedCount + $pendingActions);
</script>

{#if total > 0}
  <span
    role="status"
    class="rounded-full border border-amber-600 bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-950 dark:text-amber-100"
    data-testid="queue-counter"
  >
    {total} queued
  </span>
{/if}
