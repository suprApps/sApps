<script lang="ts">
  // Sync state of one record or view: icon, colour and a word, never colour alone. With `onResolve`, a
  // record in conflict also gets a "Review" button that opens the conflict panel (TASK-UI-012).
  let { status, detail, onResolve, subject }: {
    status: "synced" | "pending" | "conflict";
    detail?: string | undefined;
    onResolve?: (() => void) | undefined;
    /** Names the record for screen readers on the Review button, e.g. "order 1a2b3c4d". */
    subject?: string | undefined;
  } = $props();
  const label = { synced: "Synced", pending: "Pending", conflict: "Conflict" } as const;
  const icon = { synced: "✓", pending: "…", conflict: "!" } as const;
</script>

<span class="inline-flex items-center gap-1">
  <span
    role="status"
    aria-label={`Sync status: ${label[status]}${detail ? `, ${detail}` : ""}`}
    title={detail}
    data-sync={status}
    class={[
      "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium",
      status === "synced" && "border-green-700 text-green-800 dark:text-green-300",
      status === "pending" && "border-amber-600 text-amber-900 dark:text-amber-200",
      status === "conflict" && "border-red-700 text-red-800 dark:text-red-300",
    ]}
  ><span aria-hidden="true">{icon[status]}</span>{label[status]}</span>
  {#if status === "conflict" && onResolve}
    <button
      type="button"
      class="rounded-md border border-red-700 px-2 py-0.5 text-xs font-medium text-red-800 focus-visible:ring-2 focus-visible:ring-blue-600 dark:text-red-200"
      onclick={onResolve}
    >Review<span class="sr-only"> conflict{subject ? ` on ${subject}` : ""}</span></button>
  {/if}
</span>
