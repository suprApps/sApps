<script lang="ts">
  // A guest's saved reservation link: /eatout/<hubId>/reservation#<token>. The token is read from
  // after the # (never sent to a server or a log) and used only to ask for the restaurant's answer.
  import { onMount } from "svelte";
  import ReservationStatus from "$lib/consumer/ReservationStatus.svelte";

  let { data }: { data: { hubId: string } } = $props();
  let token: string | null = $state(null);
  let ready = $state(false);

  onMount(() => {
    const t = window.location.hash.slice(1);
    token = /^[A-Za-z0-9_-]{20,64}$/.test(t) ? t : null;
    ready = true;
  });
</script>

<h1 class="text-xl font-semibold">Your table</h1>
{#if ready && token}
  <ReservationStatus hubId={data.hubId} {token} />
{:else if ready}
  <p role="alert" class="mt-2 text-sm" data-testid="status-link-broken">This link is not complete. Use the link from your booking.</p>
{/if}
<p class="mt-4 text-sm"><a class="underline" href={`/eatout/${data.hubId}`}>Back to the menu</a></p>
