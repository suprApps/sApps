<script lang="ts">
  // Reservations, owner side (Eatery): the day's bookings with accept / decline, and when tables can
  // be booked (opening hours per weekday, slot length, seats per slot, largest party, notice).
  import { goto, invalidate } from "$app/navigation";
  import {
    acceptReservation, declineReservation, saveReservationSettings,
    type ReservationSettings, type ReservationView, type Result,
  } from "$lib/services/domainApi.js";
  import { formFrom, formProblem, settingsFrom, WEEKDAYS, type SettingsForm } from "$lib/reservationForm.js";
  import { readOnly } from "$stores/hub.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";
  import VerticalGate from "$lib/guards/VerticalGate.svelte";

  let { data }: { data: { date: string; settings: Result<ReservationSettings | null>; list: Result<ReservationView[]> } } = $props();

  // svelte-ignore state_referenced_locally
  let form: SettingsForm = $state(formFrom(data.settings.ok ? data.settings.data : null));
  let message: string | null = $state(null);
  let settingsMessage: string | null = $state(null);
  let busy = $state(false);
  let reasons: Record<string, string> = $state({});

  const reload = () => invalidate("app:reservations");
  const STATE = { waiting: { icon: "⏳", word: "Waiting" }, accepted: { icon: "✔", word: "Confirmed" }, declined: { icon: "✖", word: "Declined" } } as const;

  async function decide(r: ReservationView, accept: boolean) {
    busy = true;
    const res = accept ? await acceptReservation(r.reservationId) : await declineReservation(r.reservationId, (reasons[r.reservationId] ?? "").trim());
    busy = false;
    message = res.ok
      ? `${r.reference}: ${accept ? "confirmed" : "declined"}. The guest sees it on their status page.`
      : "The Hub did not save that. It may already be decided, or the Hub is read-only.";
    await reload();
  }

  async function saveSettings(event: SubmitEvent) {
    event.preventDefault();
    const problem = formProblem(form);
    if (problem) return void (settingsMessage = problem);
    busy = true;
    const res = await saveReservationSettings(settingsFrom(form));
    busy = false;
    settingsMessage = res.ok ? "Saved. Guests can book these times now." : "The Hub did not accept these settings. Check each field.";
    if (res.ok) await reload();
  }
</script>

<VerticalGate vertical="Eatery">
  <h1 class="text-xl font-semibold">Reservations</h1>

  <form class="mt-3 flex items-end gap-2" onsubmit={(e) => { e.preventDefault(); void goto(`/hub/reservations?date=${(e.currentTarget as HTMLFormElement).day.value}`); }}>
    <label class="text-sm">Day <input name="day" type="date" class="mt-1 block rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" value={data.date} /></label>
    <button type="submit" class="rounded-md border border-slate-400 px-3 py-1 text-sm">Show</button>
  </form>

  {#if message}<p role="status" class="mt-3 text-sm" data-testid="reservation-message">{message}</p>{/if}

  <section class="mt-4" aria-labelledby="day-title">
    <h2 id="day-title" class="font-semibold">Bookings on {data.date}</h2>
    {#if !data.list.ok}
      <NotLoaded reason={data.list.reason} />
    {:else if data.list.data.length === 0}
      <p role="status" class="mt-1 text-sm">No bookings on this day.</p>
    {:else}
      <table class="mt-2 w-full text-left text-sm" data-testid="reservation-table">
        <caption class="sr-only">Bookings on {data.date}, by time</caption>
        <thead><tr><th scope="col">Time</th><th scope="col">People</th><th scope="col">Guest</th><th scope="col">Phone</th><th scope="col">Note</th><th scope="col">Status</th><th scope="col">Decide</th></tr></thead>
        <tbody>
          {#each data.list.data as r (r.reservationId)}
            <tr class="border-t border-slate-200 align-top dark:border-slate-700" data-testid="reservation-row" data-state={r.state}>
              <td>{r.time}</td>
              <td>{r.partySize}</td>
              <td>{r.guestName}<br /><span class="text-xs">{r.reference}</span></td>
              <td><a class="underline" href={`tel:${r.guestPhone.replace(/[^+0-9]/g, "")}`}>{r.guestPhone}</a></td>
              <td>{r.note ?? ""}</td>
              <td><span aria-hidden="true">{STATE[r.state].icon} </span>{STATE[r.state].word}{r.declineReason ? `: ${r.declineReason}` : ""}</td>
              <td>
                {#if r.state === "waiting"}
                  <div class="flex flex-wrap items-center gap-1">
                    <button type="button" class="rounded bg-green-800 px-2 py-1 text-xs text-white disabled:bg-slate-500" disabled={busy || $readOnly} onclick={() => decide(r, true)}>Confirm {r.reference}</button>
                    <label class="sr-only" for={`reason-${r.reservationId}`}>Reason for declining {r.reference} (optional)</label>
                    <input id={`reason-${r.reservationId}`} class="w-32 rounded border border-slate-400 px-1 py-0.5 text-xs dark:bg-slate-900" maxlength="200" placeholder="Reason (optional)" bind:value={reasons[r.reservationId]} />
                    <button type="button" class="rounded border border-slate-500 px-2 py-1 text-xs disabled:opacity-60" disabled={busy || $readOnly} onclick={() => decide(r, false)}>Decline {r.reference}</button>
                  </div>
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </section>

  <form class="mt-6 grid max-w-xl gap-3 rounded-md border border-slate-300 p-4 dark:border-slate-600" onsubmit={saveSettings} aria-labelledby="settings-title" data-testid="reservation-settings" novalidate>
    <h2 id="settings-title" class="font-semibold">When guests can book</h2>
    {#if data.settings.ok && data.settings.data === null}<p class="text-sm" data-testid="reservations-off">Online booking is off. Save these settings to turn it on.</p>{/if}
    <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
      <label class="text-sm">Slot (minutes) <input type="number" class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={form.slotMinutes} min="15" max="240" /></label>
      <label class="text-sm">Seats per slot <input type="number" class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={form.seatsPerSlot} min="1" max="500" /></label>
      <label class="text-sm">Largest party <input type="number" class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={form.maxParty} min="1" /></label>
      <label class="text-sm">Days ahead <input type="number" class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={form.daysAhead} min="0" max="365" /></label>
      <label class="text-sm">Notice (minutes) <input type="number" class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={form.minNoticeMinutes} min="0" /></label>
      <label class="text-sm">Time zone <input class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={form.timeZone} maxlength="64" /></label>
    </div>
    <fieldset class="grid gap-1">
      <legend class="text-sm font-medium">Opening hours for bookings</legend>
      {#each form.days as d (d.weekday)}
        <div class="flex flex-wrap items-center gap-2 text-sm" data-weekday={d.weekday}>
          <label class="w-28"><input type="checkbox" bind:checked={d.open} /> {WEEKDAYS[d.weekday]}</label>
          <label>from <input type="time" class="rounded border border-slate-400 px-1 dark:bg-slate-900" bind:value={d.opens} disabled={!d.open} aria-label={`${WEEKDAYS[d.weekday]} opens`} /></label>
          <label>to <input type="time" class="rounded border border-slate-400 px-1 dark:bg-slate-900" bind:value={d.closes} disabled={!d.open} aria-label={`${WEEKDAYS[d.weekday]} closes`} /></label>
        </div>
      {/each}
    </fieldset>
    {#if settingsMessage}<p role="status" class="text-sm" data-testid="settings-message">{settingsMessage}</p>{/if}
    <button type="submit" class="justify-self-start rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white disabled:bg-slate-500" disabled={busy || $readOnly}>Save booking times</button>
  </form>
</VerticalGate>
