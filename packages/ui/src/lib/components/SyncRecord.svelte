<script lang="ts">
  // Sync state of one record or view: icon, colour and a word, never colour alone.
  let { status, detail }: { status: "synced" | "pending" | "conflict"; detail?: string | undefined } = $props();
  const label = { synced: "Synced", pending: "Pending", conflict: "Conflict" } as const;
  const icon = { synced: "✓", pending: "…", conflict: "!" } as const;
</script>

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
