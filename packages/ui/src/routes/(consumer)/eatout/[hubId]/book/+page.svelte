<script lang="ts">
  // Book a table: pick a day and how many people, see the times with room, choose one, give a name
  // and a phone number, send. The restaurant confirms or declines; the guest keeps a status link.
  // Reads only the Hub's public endpoints.
  import {
    getAvailability, reservationLink, submitReservation,
    type Availability, type PublicMenu, type PublicResult, type ReservationReceipt,
  } from "$lib/consumer/publicApi.js";
  import { validPhone } from "$lib/consumer/cart.js";
  import ReservationStatus from "$lib/consumer/ReservationStatus.svelte";

  let { data }: { data: { hubId: string; menu: PublicResult<PublicMenu> } } = $props();

  let date = $state("");
  let partySize = $state(2);
  let times: PublicResult<Availability> | null = $state(null);
  let chosen: string | null = $state(null);
  let guestName = $state("");
  let guestPhone = $state("");
  let note = $state("");
  let sending = $state(false);
  let looking = $state(false);
  let problem: string | null = $state(null);
  let receipt: ReservationReceipt | null = $state(null);

  const WHY = {
    closed: "This restaurant is not taking bookings online right now.",
    busy: "Too many bookings at once. Please wait a minute and try again.",
    refused: "The restaurant could not take this booking.",
    failed: "Something went wrong. Please try again in a moment.",
  } as const;

  async function findTimes(event: SubmitEvent) {
    event.preventDefault();
    problem = null;
    chosen = null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return void (problem = "Please pick a day.");
    if (!Number.isInteger(partySize) || partySize < 1) return void (problem = "Please say how many people.");
    looking = true;
    times = await getAvailability(data.hubId, date, partySize);
    looking = false;
  }

  async function book(event: SubmitEvent) {
    event.preventDefault();
    problem = null;
    if (!chosen) return void (problem = "Please choose a time.");
    if (!guestName.trim()) return void (problem = "Please give your name.");
    if (!validPhone(guestPhone)) return void (problem = "Please give a phone number the restaurant can call.");
    sending = true;
    const r = await submitReservation(data.hubId, {
      date, time: chosen, partySize, guestName: guestName.trim(), guestPhone: guestPhone.trim(), ...(note.trim() ? { note: note.trim() } : {}),
    });
    sending = false;
    if (r.ok) receipt = r.data;
    else {
      problem = r.why === "refused" && r.reason ? `${WHY.refused} ${r.reason[0]!.toUpperCase()}${r.reason.slice(1)}.` : WHY[r.why];
      if (r.why === "refused") times = await getAvailability(data.hubId, date, partySize); // show what is left now
    }
  }
</script>

{#if !data.menu.ok}
  <h1 class="text-xl font-semibold">Book a table</h1>
  <p role="alert" class="mt-2 text-sm" data-testid="booking-unavailable">{WHY[data.menu.why]}</p>
{:else if receipt}
  <section aria-labelledby="booked-title" class="rounded-md border-2 border-green-700 p-4" data-testid="booking-confirmation">
    <h1 id="booked-title" class="text-lg font-semibold"><span aria-hidden="true">✔ </span>Booking sent to {data.menu.data.hub.name}</h1>
    <p class="mt-2 text-sm">Your reference is <strong class="text-base" data-testid="booking-reference">{receipt.reference}</strong>. Quote it when you arrive or call.</p>
    <ReservationStatus hubId={data.hubId} token={receipt.statusToken} />
    <p class="mt-2 text-xs">To check later, keep <a class="underline" data-testid="reservation-link" href={reservationLink(data.hubId, receipt.statusToken)}>this link</a>. Anyone with it can see whether your table is confirmed.</p>
  </section>
{:else}
  <h1 class="text-xl font-semibold">Book a table at {data.menu.data.hub.name}</h1>

  <form class="mt-3 flex flex-wrap items-end gap-3" onsubmit={findTimes} aria-label="Find a time" novalidate>
    <label class="text-sm">Day <input type="date" class="mt-1 block rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={date} required /></label>
    <label class="text-sm">People <input type="number" min="1" max="500" class="mt-1 block w-20 rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={partySize} required /></label>
    <button type="submit" class="rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white disabled:bg-slate-500 focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2" disabled={looking}>{looking ? "Looking…" : "Find times"}</button>
  </form>

  {#if times && !times.ok}
    <p role="alert" class="mt-3 text-sm" data-testid="times-problem">{WHY[times.why]}</p>
  {:else if times && times.ok}
    {@const a = times.data}
    {#if a.maxParty === 0}
      <p role="status" class="mt-3 text-sm" data-testid="no-times">This restaurant does not take bookings online.</p>
    {:else if a.partySize > a.maxParty}
      <p role="status" class="mt-3 text-sm" data-testid="no-times">Online bookings are for up to {a.maxParty} people. Please call the restaurant.</p>
    {:else if !a.open}
      <p role="status" class="mt-3 text-sm" data-testid="no-times">No bookings on that day. Please try another day.</p>
    {:else}
      <!-- novalidate: the page's own messages say what is missing, in words. -->
      <form class="mt-4 grid max-w-md gap-2 rounded-md border border-slate-300 p-4 dark:border-slate-600" onsubmit={book} aria-labelledby="book-title" data-testid="booking-form" novalidate>
        <h2 id="book-title" class="text-lg font-semibold">Choose a time</h2>
        <fieldset class="flex flex-wrap gap-2" data-testid="slots">
          <legend class="sr-only">Times on {a.date}</legend>
          {#each a.slots as s (s.time)}
            <label class="rounded border px-3 py-1 text-sm has-[:checked]:border-blue-700 has-[:checked]:bg-blue-700 has-[:checked]:text-white has-[:disabled]:opacity-60" data-slot={s.time}>
              <input type="radio" name="time" value={s.time} bind:group={chosen} disabled={!s.fits} class="sr-only" />
              {s.time}{s.fits ? "" : s.seatsLeft === 0 ? " (full)" : ` (${s.seatsLeft} left)`}
            </label>
          {/each}
        </fieldset>
        <label class="text-sm">Your name <input class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={guestName} maxlength="80" autocomplete="name" required /></label>
        <label class="text-sm">Phone number <input class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={guestPhone} maxlength="20" inputmode="tel" autocomplete="tel" required /></label>
        <label class="text-sm">Note for the restaurant (optional) <input class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={note} maxlength="200" /></label>
        {#if problem}<p role="alert" class="text-sm text-red-800 dark:text-red-300" data-testid="booking-problem">{problem}</p>{/if}
        <button type="submit" class="mt-2 justify-self-start rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white disabled:bg-slate-500 focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2" disabled={sending}>{sending ? "Sending…" : "Book table"}</button>
        <p class="text-xs">Your name and number go only to this restaurant.</p>
      </form>
    {/if}
  {/if}
  {#if problem && !(times && times.ok && times.data.open)}<p role="alert" class="mt-3 text-sm text-red-800 dark:text-red-300" data-testid="booking-problem">{problem}</p>{/if}
{/if}
<p class="mt-4 text-sm"><a class="underline" href={`/eatout/${data.hubId}`}>Back to the menu</a></p>
