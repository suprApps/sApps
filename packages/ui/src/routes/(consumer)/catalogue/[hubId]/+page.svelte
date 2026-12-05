<script lang="ts">
  // Public catalogue (TASK-UI-032, REQ-UI-CON-003/004): what a Hub offers, searchable by name and
  // category. The search is a plain GET form, so the address can be shared. Reads only the Hub's
  // public catalogue endpoint; nothing here can order or change anything.
  import type { CatalogueSearch, PublicCatalogue, PublicResult } from "$lib/consumer/publicApi.js";
  import { price } from "$lib/consumer/cart.js";

  let { data }: { data: { hubId: string; search: CatalogueSearch; catalogue: PublicResult<PublicCatalogue> } } = $props();

  const WHY = {
    closed: "This catalogue is not open right now.",
    busy: "Too many searches at once. Please wait a minute and try again.",
    refused: "That search could not be run.",
    failed: "Something went wrong. Please try again in a moment.",
  } as const;
  const searched = $derived(Boolean(data.search.q || data.search.category));
</script>

{#if !data.catalogue.ok}
  <h1 class="text-xl font-semibold">Catalogue</h1>
  <p role="alert" class="mt-2 text-sm" data-testid="catalogue-unavailable">{WHY[data.catalogue.why]}</p>
{:else}
  {@const c = data.catalogue.data}
  <h1 class="text-xl font-semibold">{c.hub.name}</h1>
  <p class="mt-1 text-sm">What {c.hub.name} offers.</p>

  <form method="GET" class="mt-4 flex flex-wrap items-end gap-2" role="search" aria-label="Search the catalogue" data-sveltekit-keepfocus data-testid="catalogue-search">
    <label class="text-sm">Search
      <input class="mt-1 block w-56 rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" type="search" name="q" value={data.search.q ?? ""} maxlength="100" />
    </label>
    {#if c.categories.length > 0}
      <label class="text-sm">Category
        <select class="mt-1 block rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" name="category">
          <option value="" selected={!data.search.category}>All</option>
          {#each c.categories as cat (cat)}<option value={cat} selected={data.search.category === cat}>{cat}</option>{/each}
        </select>
      </label>
    {/if}
    <button type="submit" class="rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2">Search</button>
    {#if searched}<a class="text-sm underline" href={`/catalogue/${data.hubId}`}>Show everything</a>{/if}
  </form>

  <p role="status" class="mt-4 text-sm" data-testid="result-count">
    {#if c.total === 0}
      {searched ? "Nothing matches that search." : "The catalogue is empty right now."}
    {:else if c.total > c.items.length}
      Showing {c.items.length} of {c.total} items. Search to narrow them down.
    {:else}
      {c.total} item{c.total === 1 ? "" : "s"}
    {/if}
  </p>

  <ul class="mt-2 divide-y divide-slate-200 dark:divide-slate-700" data-testid="catalogue-results">
    {#each c.items as item (item.itemId)}
      <li class="flex flex-wrap items-baseline justify-between gap-2 py-2" data-testid="catalogue-item" data-item={item.name}>
        <div>
          <h2 class="font-medium">{item.name}</h2>
          {#if item.description}<p class="text-sm">{item.description}</p>{/if}
          {#if item.category}<p class="text-xs">{item.category}</p>{/if}
        </div>
        <div class="text-right text-sm">
          <p class="font-medium">{price(item.priceMinor, item.currency)}</p>
          {#if !item.available}<p data-testid="not-available"><span aria-hidden="true">– </span>Not available right now</p>{/if}
        </div>
      </li>
    {/each}
  </ul>
{/if}
