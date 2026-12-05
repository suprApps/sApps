<script lang="ts">
  import type { Snippet } from "svelte";
  import { page } from "$app/state";
  import AppShell from "$components/shell/AppShell.svelte";

  let { data, children }: { data: { connected: boolean }; children: Snippet } = $props();
</script>

<AppShell connected={data.connected} current={page.url.pathname}>
  {@render children()}
</AppShell>
