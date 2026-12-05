<script lang="ts">
  // Why a P2I view has no data: never a blank panel.
  import type { Result } from "$lib/services/domainApi.js";

  let { reason }: { reason: Extract<Result<unknown>, { ok: false }>["reason"] } = $props();
  const text = {
    "not-connected": "Not connected to a Hub — no data to show.",
    "not-found": "Not found on this Hub.",
    "not-enabled": "This part of sApps is not available for your kind of Hub.",
    rejected: "The Hub refused this change. It may be read-only, or the change was already made.",
    failed: "The Hub could not send this data. Try again in a moment.",
  } as const;
</script>

<p role="status" class="rounded-md border border-slate-300 bg-slate-50 px-3 py-2 text-sm text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100" data-testid="not-loaded">{text[reason]}</p>
