<script lang="ts">
  // /hub/agent: the BYO-Agent chat surface (TASK-UI-040). Renders state only; the Hub shell plugs the
  // agent in with `agentChat.setPort(...)`.
  import ChatThread from "$components/agent/ChatThread.svelte";
  import { agentChat } from "$stores/agent.js";
  import { isOnline, readOnly } from "$stores/hub.js";
</script>

<ChatThread agent={agentChat} offline={!$isOnline} readOnly={$readOnly} />
