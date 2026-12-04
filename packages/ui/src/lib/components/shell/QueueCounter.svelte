<script lang="ts">
  // How many outbound B2B messages wait for a peer. Hidden when nothing is queued.
  import { queuedCount } from "$stores/hub.js";
</script>

{#if $queuedCount > 0}
  <span
    role="status"
    class="rounded-full border border-amber-600 bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-950 dark:text-amber-100"
    data-testid="queue-counter"
  >
    {$queuedCount} queued
  </span>
{/if}
