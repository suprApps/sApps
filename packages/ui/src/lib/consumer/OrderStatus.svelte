<script lang="ts">
  // Is the order accepted? Asks the restaurant's Hub now and every 15 s while the answer is
  // "waiting" (only while the page is visible), and stops once it is decided. Icon + word, never
  // colour alone; the line is a live region, so a screen reader hears the change.
  import { onMount } from "svelte";
  import { getGuestOrderStatus, type GuestOrderStatus, type PublicResult } from "./publicApi.js";

  let { hubId, token, everyMs = 15_000 }: { hubId: string; token: string; everyMs?: number } = $props();
  let result: PublicResult<GuestOrderStatus> | null = $state(null);

  onMount(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const check = async () => {
      if (stopped) return;
      if (document.visibilityState === "visible" || result === null) result = await getGuestOrderStatus(hubId, token);
      const waiting = !result || !result.ok || result.data.state === "waiting";
      if (waiting && !stopped) timer = setTimeout(check, everyMs);
    };
    void check();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  });
</script>

<div role="status" aria-live="polite" class="mt-3 rounded-md border px-3 py-2 text-sm" data-testid="order-status" data-state={result?.ok ? result.data.state : "unknown"}>
  {#if result === null}
    Checking with the restaurant…
  {:else if !result.ok}
    {result.why === "closed" ? "This order cannot be checked right now." : "Could not check the order just now. Trying again soon."}
  {:else if result.data.state === "waiting"}
    <span aria-hidden="true">… </span>Waiting for the restaurant to accept your order.
  {:else if result.data.state === "accepted"}
    <span aria-hidden="true">✓ </span><strong>Accepted.</strong> The restaurant is preparing your order.
  {:else}
    <span aria-hidden="true">✕ </span><strong>Declined.</strong>{result.data.reason ? ` The restaurant said: ${result.data.reason}` : " The restaurant could not take this order."}
  {/if}
</div>
