<script lang="ts">
  // SyncBadge — MUST be shown on every view that displays replicated data.
  // UI steering: "synced | pending | conflict" — icon + color + label (never color alone).
  import { syncStatus } from "$stores/hub.js";
  import { CheckCircle, Clock, AlertTriangle } from "lucide-svelte";
</script>

<span
  class="sync-badge"
  role="status"
  aria-label="Sync status: {$syncStatus}"
>
  {#if $syncStatus === "synced"}
    <CheckCircle size={14} class="text-green-600" aria-hidden="true" />
    <span class="text-green-700 dark:text-green-400">Synced</span>
  {:else if $syncStatus === "pending"}
    <Clock size={14} class="text-amber-600" aria-hidden="true" />
    <span class="text-amber-700 dark:text-amber-400">Pending</span>
  {:else}
    <AlertTriangle size={14} class="text-red-600" aria-hidden="true" />
    <span class="text-red-700 dark:text-red-400">Conflict</span>
  {/if}
</span>

<style>
  .sync-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.75rem;
    font-weight: 500;
  }
</style>
