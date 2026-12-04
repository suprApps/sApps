<script lang="ts">
  // The agent chat panel: history, then the input. Driven by an AgentStore (stores/agent.ts).
  // Offline (island mode) or with no agent set up, the panel says so and the input is disabled:
  // no spinner, no blank panel. Earlier messages stay visible.
  import type { AgentStore } from "$stores/agent.js";
  import { MAX_MESSAGE_CHARS } from "$stores/agent.js";
  import ChatMessage from "./ChatMessage.svelte";

  let { agent, offline = false, readOnly = false }: { agent: AgentStore; offline?: boolean; readOnly?: boolean } = $props();
  // The agent can create records, so a suspended (read-only) Hub cannot use it either.
  const blocked = $derived(!$agent.available || readOnly);
  let draft = $state("");

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const text = draft;
    draft = "";
    await agent.send(text);
  }
</script>

<section class="flex h-full flex-col gap-3" aria-labelledby="agent-chat-title">
  <h2 id="agent-chat-title" class="text-lg font-semibold">Agent</h2>

  {#if blocked}
    <p role="status" class="rounded-md border border-amber-600 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100" data-testid="agent-unavailable">
      {offline ? "Agent unavailable — Hub is offline" : readOnly ? "Agent unavailable — this Hub is read-only" : "Agent unavailable — no agent is set up for this Hub"}
    </p>
  {/if}

  <ol class="flex flex-1 flex-col gap-2 overflow-y-auto" aria-live="polite" aria-label="Conversation">
    {#each $agent.messages as message (message.id)}
      <ChatMessage {message} />
    {/each}
  </ol>

  <form class="flex gap-2" onsubmit={submit}>
    <label for="agent-input" class="sr-only">Message to the agent</label>
    <textarea
      id="agent-input"
      bind:value={draft}
      maxlength={MAX_MESSAGE_CHARS}
      rows="2"
      disabled={blocked || $agent.sending}
      class="flex-1 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-500 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100"
    ></textarea>
    <button
      type="submit"
      disabled={blocked || $agent.sending || draft.trim() === ""}
      class="rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:cursor-not-allowed disabled:bg-slate-400"
    >
      {$agent.sending ? "Sending…" : "Send"}
    </button>
  </form>
</section>
