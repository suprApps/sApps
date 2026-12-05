<script lang="ts">
  // Another Hub, as a person reads it: the name it signed for itself, with its short DID beside it.
  // A Hub picks its own name, so the DID always shows too: two Hubs can share a name, never a DID.
  import { shortDid } from "$lib/p2pView.js";

  let { did, name }: { did: string; name: string | null } = $props();
</script>

<span title={did} data-testid="hub-name">{#if name}{name} <span class="text-xs text-slate-600 dark:text-slate-300">({shortDid(did)})</span>{:else}{shortDid(did)}{/if}</span>
