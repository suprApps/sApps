<script lang="ts">
  // Consumer shell (TASK-UI-030): what a Hub's customers see (EatOut, the public catalogue).
  // No nav rail, no Hub, auth or agent store, no Hub token: these pages read only a Hub's public
  // projection endpoints. tools/consumerBoundary.ts checks the imports of every file here.
  import type { Snippet } from "svelte";

  let { children }: { children: Snippet } = $props();
</script>

<div class="flex min-h-screen flex-col bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-100" data-testid="consumer-shell">
  <header class="border-b border-slate-200 px-4 py-2 dark:border-slate-700">
    <span class="font-semibold">sApps</span>
  </header>
  <main class="flex-1 p-4">
    {@render children()}
  </main>
  <footer class="border-t border-slate-200 px-4 py-2 text-xs dark:border-slate-700">Powered by sApps</footer>
</div>
