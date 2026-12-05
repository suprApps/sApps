<script lang="ts">
  // The conflict review panel (TASK-UI-012, REQ-UI-SYNC-002/003). Mounted once in the shell, driven by
  // conflictStore. A modal <dialog> on the right: focus stays inside while it is open, Esc closes it,
  // focus goes back where it was. Shows the two versions field by field (the differing rows marked with
  // a word and an icon, not colour alone) and offers exactly two choices: Accept local, Accept remote.
  // It never decides on its own; a refused choice keeps the panel open and says why.
  import { closeConflict, conflictStore, diffFields } from "$stores/conflict.js";
  import { readOnly } from "$stores/hub.js";
  import type { Result } from "$lib/services/domainApi.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";

  let dialog: HTMLDialogElement;
  let busy: "local" | "remote" | null = $state(null);
  let failure: Extract<Result<unknown>, { ok: false }>["reason"] | null = $state(null);
  let returnFocus: HTMLElement | null = null;

  const record = $derived($conflictStore.record);
  const rows = $derived(record ? diffFields(record.localVersion, record.remoteVersion) : []);

  $effect(() => {
    if ($conflictStore.open && record && !dialog.open) {
      returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      failure = null;
      dialog.showModal();
    } else if (!$conflictStore.open && dialog.open) {
      dialog.close();
    }
  });

  function onclose() {
    busy = null;
    if ($conflictStore.open) closeConflict();
    returnFocus?.focus();
    returnFocus = null;
  }

  /** Keep Tab inside the panel: a modal dialog alone lets focus leave for the browser's own controls. */
  function trapTab(event: KeyboardEvent) {
    if (event.key !== "Tab") return;
    const focusable = Array.from(dialog.querySelectorAll<HTMLElement>("button:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])"));
    if (focusable.length === 0) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  }

  async function accept(side: "local" | "remote") {
    if (!record || busy) return;
    busy = side;
    failure = null;
    const r = await (side === "local" ? record.onAcceptLocal() : record.onAcceptRemote());
    busy = null;
    if (r.ok) closeConflict();
    else failure = r.reason;
  }
</script>

<dialog
  bind:this={dialog}
  {onclose}
  onkeydown={trapTab}
  aria-labelledby="conflict-panel-title"
  aria-describedby="conflict-panel-help"
  class="ml-auto mr-0 h-full max-h-none w-full max-w-lg overflow-y-auto bg-white p-4 text-slate-900 dark:bg-slate-900 dark:text-slate-100"
  data-testid="conflict-panel"
>
  {#if record}
    <h2 id="conflict-panel-title" class="text-lg font-semibold">{record.title}</h2>
    <p id="conflict-panel-help" class="mt-1 text-sm">The two versions disagree. Choose which one this Hub keeps.</p>

    <table class="mt-3 w-full text-left text-sm" data-testid="conflict-diff">
      <caption class="sr-only">Field by field: {record.localLabel} and {record.remoteLabel}</caption>
      <thead>
        <tr class="border-b border-slate-300 dark:border-slate-600">
          <th scope="col" class="py-1 pr-2">Field</th>
          <th scope="col" class="py-1 pr-2">{record.localLabel}</th>
          <th scope="col" class="py-1 pr-2">{record.remoteLabel}</th>
          <th scope="col" class="py-1"><span class="sr-only">Same or different</span></th>
        </tr>
      </thead>
      <tbody>
        {#each rows as row (row.field)}
          <tr class={["border-b border-slate-200 dark:border-slate-700", row.differs && "font-semibold text-red-800 dark:text-red-300"]} data-differs={row.differs}>
            <th scope="row" class="py-1 pr-2 font-normal">{row.field}</th>
            <td class="py-1 pr-2">{row.local}</td>
            <td class="py-1 pr-2">{row.remote}</td>
            <td class="py-1">{#if row.differs}<span aria-hidden="true">≠ </span>differs{:else}same{/if}</td>
          </tr>
        {/each}
      </tbody>
    </table>

    {#if $readOnly}
      <p role="status" class="mt-3 rounded-md border border-amber-600 px-3 py-2 text-sm" data-testid="read-only-note">This Hub is read-only, so no choice can be made now.</p>
    {/if}
    {#if failure}
      <div class="mt-3"><NotLoaded reason={failure} /></div>
    {/if}

    <div class="mt-4 grid gap-3 sm:grid-cols-2">
      <div>
        <button
          type="button"
          class="w-full rounded-md bg-blue-700 px-3 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-slate-500 focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
          disabled={$readOnly || busy !== null}
          aria-describedby="accept-local-means"
          onclick={() => accept("local")}
        >{busy === "local" ? "Saving…" : "Accept local"}</button>
        <p id="accept-local-means" class="mt-1 text-xs">{record.localMeans}</p>
      </div>
      <div>
        <button
          type="button"
          class="w-full rounded-md border-2 border-blue-700 px-3 py-2 text-sm font-medium text-blue-800 disabled:cursor-not-allowed disabled:border-slate-500 disabled:text-slate-600 focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 dark:text-blue-200"
          disabled={$readOnly || busy !== null}
          aria-describedby="accept-remote-means"
          onclick={() => accept("remote")}
        >{busy === "remote" ? "Saving…" : "Accept remote"}</button>
        <p id="accept-remote-means" class="mt-1 text-xs">{record.remoteMeans}</p>
      </div>
    </div>
  {/if}
  <button type="button" class="mt-4 rounded-md border border-slate-400 px-3 py-1 text-sm focus-visible:ring-2 focus-visible:ring-blue-600" onclick={() => dialog.close()}>Close without choosing</button>
</dialog>
