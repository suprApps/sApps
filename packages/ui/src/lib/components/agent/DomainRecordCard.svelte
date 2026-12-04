<script lang="ts">
  // A domain record a tool result points to: record type, id and status, linking to its ERP view.
  // The href is built by recordRefsFrom (stores/agent.ts), never taken from the agent's reply.
  import type { DomainRecordRef } from "$stores/agent.js";

  let { record }: { record: DomainRecordRef } = $props();
</script>

<a
  href={record.href}
  class="flex flex-col gap-1 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
  data-testid="domain-record-card"
>
  <span class="font-medium">{record.kind}</span>
  <span class="font-mono text-xs">{record.id}</span>
  {#if record.status}
    <span class="text-xs">Status: {record.status}</span>
  {/if}
</a>
