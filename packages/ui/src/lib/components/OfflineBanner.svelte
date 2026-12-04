<script lang="ts">
  // OfflineBanner: persistent while the Hub is in island mode.
  // UI steering: "Offline mode shows a persistent banner; no feature silently fails."
  import { isOnline } from "$stores/hub.js";
</script>

{#if !$isOnline}
  <div
    role="alert"
    class="flex items-center gap-2 border-b border-red-300 bg-red-50 px-4 py-2 text-sm font-medium text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-100"
    data-testid="offline-banner"
  >
    <span aria-hidden="true">⚠</span>
    <span>Offline — changes are queued and will sync when you reconnect</span>
  </div>
{/if}
