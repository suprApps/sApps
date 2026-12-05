<script lang="ts">
  // A prominent warning on a PO whose supplier invoice does not match: icon, words and colour (REQ-UI-PP-003).
  import { AlertTriangle } from "lucide-svelte";

  let { count, onreview }: { count: number; onreview: () => void } = $props();
</script>

<div
  role="alert"
  class="flex flex-wrap items-center gap-3 rounded-md border-2 border-red-700 bg-red-50 px-4 py-3 text-red-900 dark:bg-red-950 dark:text-red-100"
  data-testid="match-exception-alert"
>
  <AlertTriangle size={20} aria-hidden="true" />
  <p class="flex-1 text-sm font-medium">
    {count === 1 ? "1 invoice mismatch needs" : `${count} invoice mismatches need`} a person to check it before this order can be paid.
  </p>
  <button
    type="button"
    class="rounded-md border border-red-800 bg-white px-3 py-1 text-sm font-medium text-red-900 focus-visible:ring-2 focus-visible:ring-blue-600 dark:bg-red-900 dark:text-white"
    onclick={onreview}
  >Review and resolve</button>
</div>
