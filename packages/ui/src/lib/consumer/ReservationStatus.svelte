<script lang="ts">
  // The restaurant's answer to a reservation. Asks now and every 15 s while it is "waiting" (only
  // while the page is visible), and stops once it is decided. Icon + word, never colour alone; the
  // line is a live region, so a screen reader hears the change.
  import { onMount } from "svelte";
  import { getReservationStatus, type PublicResult, type ReservationStatus } from "./publicApi.js";

  let { hubId, token, everyMs = 15_000 }: { hubId: string; token: string; everyMs?: number } = $props();
  let result: PublicResult<ReservationStatus> | null = $state(null);

  onMount(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const check = async () => {
      if (stopped) return;
      if (document.visibilityState === "visible" || result === null) result = await getReservationStatus(hubId, token);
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

<div role="status" aria-live="polite" class="mt-3 rounded-md border px-3 py-2 text-sm" data-testid="reservation-status" data-state={result?.ok ? result.data.state : "unknown"}>
  {#if result === null}
    Checking with the restaurant…
  {:else if !result.ok}
    {result.why === "closed" ? "This reservation cannot be checked right now." : "Could not check just now. Trying again soon."}
  {:else}
    {@const r = result.data}
    <p>{r.partySize} {r.partySize === 1 ? "person" : "people"}, {r.date} at {r.time}. Reference <strong>{r.reference}</strong>.</p>
    {#if r.state === "waiting"}
      <p class="mt-1"><span aria-hidden="true">⏳ </span>Waiting for the restaurant to confirm your table.</p>
    {:else if r.state === "accepted"}
      <p class="mt-1"><span aria-hidden="true">✔ </span><strong>Confirmed.</strong> Your table is booked.</p>
    {:else}
      <p class="mt-1"><span aria-hidden="true">✖ </span><strong>Declined.</strong>{r.reason ? ` The restaurant said: ${r.reason}` : " The restaurant could not take this booking."}</p>
    {/if}
  {/if}
</div>
