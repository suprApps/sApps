<script lang="ts">
  // The review panel for a PO's match exceptions: each difference in plain words, the row that differs
  // marked with a word and an icon, and a Resolve button per open one. Never resolves on its own.
  // A modal <dialog> on the right: focus stays inside, Esc closes.
  import { onMount } from "svelte";
  import { resolveMatchException, type PoDetail, type Result } from "$lib/services/domainApi.js";
  import { exceptionDiff } from "$lib/p2pView.js";
  import { readOnly } from "$stores/hub.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";

  let { order, onclose, onresolved }: { order: PoDetail; onclose: () => void; onresolved: () => void | Promise<void> } = $props();
  let dialog: HTMLDialogElement;
  let busy: string | null = $state(null);
  let failure: Extract<Result<unknown>, { ok: false }>["reason"] | null = $state(null);

  const open = $derived(order.exceptions.filter((e) => e.status === "open"));
  const done = $derived(order.exceptions.filter((e) => e.status === "resolved"));

  onMount(() => dialog.showModal());

  async function resolve(exceptionId: string) {
    busy = exceptionId;
    failure = null;
    const r = await resolveMatchException(exceptionId);
    busy = null;
    if (r.ok) await onresolved();
    else failure = r.reason;
  }
</script>

<dialog
  bind:this={dialog}
  onclose={onclose}
  aria-labelledby="conflict-title"
  class="ml-auto mr-0 h-full max-h-none w-full max-w-md overflow-y-auto bg-white p-4 text-slate-900 dark:bg-slate-900 dark:text-slate-100"
  data-testid="conflict-panel"
>
  <h2 id="conflict-title" class="text-lg font-semibold">Invoice mismatches</h2>
  <p class="mt-1 text-sm">Check each difference. Resolve accepts the invoice as it is.</p>
  {#if $readOnly}
    <p role="status" class="mt-2 rounded-md border border-amber-600 px-3 py-2 text-sm" data-testid="read-only-note">This Hub is read-only, so nothing can be resolved now.</p>
  {/if}
  {#if failure}
    <div class="mt-2"><NotLoaded reason={failure} /></div>
  {/if}

  {#if open.length === 0}
    <p role="status" class="mt-3 text-sm">No open mismatches.</p>
  {/if}
  <ul class="mt-3 space-y-3">
    {#each open as e (e.exceptionId)}
      {@const diff = exceptionDiff(e, order.currency)}
      <li class="rounded-md border border-red-700 p-3" data-testid="exception-item">
        <h3 class="font-medium">{diff.title}</h3>
        <table class="mt-2 w-full text-sm">
          <caption class="sr-only">{diff.title}</caption>
          <tbody>
            {#each diff.rows as row (row.label)}
              <tr class={row.differs ? "font-semibold text-red-800 dark:text-red-300" : ""}>
                <th scope="row" class="py-0.5 pr-3 text-left font-normal">{row.label}</th>
                <td class="py-0.5">{row.value}</td>
                <td class="py-0.5">{#if row.differs}<span aria-hidden="true">!</span> differs{/if}</td>
              </tr>
            {/each}
          </tbody>
        </table>
        <button
          type="button"
          class="mt-2 rounded-md bg-blue-700 px-3 py-1 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-slate-400 focus-visible:ring-2 focus-visible:ring-blue-600"
          disabled={$readOnly || busy !== null}
          onclick={() => resolve(e.exceptionId)}
        >{busy === e.exceptionId ? "Resolving…" : "Resolve"}</button>
      </li>
    {/each}
  </ul>

  {#if done.length > 0}
    <h3 class="mt-4 text-sm font-semibold">Already resolved</h3>
    <ul class="mt-1 space-y-1 text-sm">
      {#each done as e (e.exceptionId)}
        <li><span aria-hidden="true">✓</span> {exceptionDiff(e, order.currency).title}, {e.resolvedAt?.slice(0, 10)}</li>
      {/each}
    </ul>
  {/if}

  <button type="button" class="mt-4 rounded-md border border-slate-400 px-3 py-1 text-sm focus-visible:ring-2 focus-visible:ring-blue-600" onclick={() => dialog.close()}>Close</button>
</dialog>
