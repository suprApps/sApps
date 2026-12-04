<script lang="ts">
  // One message in the agent chat. Text is rendered as text (never HTML). Assistant messages may carry
  // domain record cards; nothing else from the agent's reply is shown.
  import type { ChatMessage } from "$stores/agent.js";
  import DomainRecordCard from "./DomainRecordCard.svelte";

  let { message }: { message: ChatMessage } = $props();
  const label = { user: "You", assistant: "Agent", notice: "Notice" } as const;
</script>

<li
  class={[
    "flex flex-col gap-2 rounded-lg px-3 py-2 text-sm",
    message.role === "user" && "self-end bg-blue-700 text-white",
    message.role === "assistant" && "self-start bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100",
    message.role === "notice" && "self-center border border-amber-600 bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-100",
  ]}
  data-role={message.role}
>
  <span class="text-xs font-semibold">{label[message.role]}</span>
  <p class="whitespace-pre-wrap">{message.text}</p>
  {#if message.role === "assistant" && message.records.length > 0}
    <ul class="flex flex-col gap-2" aria-label="Records">
      {#each message.records as record (record.kind + record.id)}
        <li><DomainRecordCard {record} /></li>
      {/each}
    </ul>
  {/if}
</li>
