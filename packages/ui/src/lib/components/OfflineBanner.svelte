<script lang="ts">
  // OfflineBanner — persistent banner shown when Hub is in island mode.
  // UI steering: "Offline mode shows a persistent banner; no feature silently fails."
  import { isOnline } from "$stores/hub.js";
  import { WifiOff } from "lucide-svelte";
</script>

{#if !$isOnline}
  <div
    role="alert"
    aria-live="assertive"
    class="offline-banner"
  >
    <WifiOff size={16} aria-hidden="true" />
    <span>Offline — changes are queued and will sync when you reconnect</span>
  </div>
{/if}

<style>
  .offline-banner {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 1rem;
    background: rgb(239 68 68 / 0.1);
    border-bottom: 1px solid rgb(239 68 68 / 0.3);
    color: #b91c1c;
    font-size: 0.875rem;
    font-weight: 500;
  }
</style>
