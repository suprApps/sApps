<script lang="ts">
  // The Hub shell (TASK-UI-011): header (name, sync badge, queue counter), offline and suspension
  // banners, the vertical-gated nav rail, and the page.
  import type { Snippet } from "svelte";
  import { hubName, hubStatus } from "$stores/hub.js";
  import OfflineBanner from "../OfflineBanner.svelte";
  import SyncBadge from "../SyncBadge.svelte";
  import QueueCounter from "./QueueCounter.svelte";
  import NavRail from "./NavRail.svelte";
  import ConflictPanel from "../ConflictPanel.svelte";

  let { connected = true, current = "", children }: { connected?: boolean; current?: string; children?: Snippet } = $props();
</script>

<div class="flex min-h-screen flex-col bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-100">
  <header class="flex items-center gap-3 border-b border-slate-200 px-4 py-2 dark:border-slate-700">
    <span class="font-semibold">{$hubName || "sApps Hub"}</span>
    <SyncBadge />
    <QueueCounter />
  </header>

  <OfflineBanner />
  {#if !connected}
    <div role="status" class="border-b border-slate-300 bg-slate-100 px-4 py-2 text-sm text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100" data-testid="not-connected">
      Not connected to a Hub — showing no Hub data
    </div>
  {/if}
  {#if $hubStatus === "suspended"}
    <div role="alert" class="border-b border-amber-600 bg-amber-50 px-4 py-2 text-sm font-medium text-amber-900 dark:bg-amber-950 dark:text-amber-100" data-testid="suspended-banner">
      This Hub is suspended — read-only until the suspension is resolved
    </div>
  {/if}

  <div class="flex flex-1">
    <NavRail {current} />
    <main class="flex-1 p-4">
      {@render children?.()}
    </main>
  </div>
  <ConflictPanel />
</div>
