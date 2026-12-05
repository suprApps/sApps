<script lang="ts">
  // The Eatery's guest menu (owner side): add items, change a price, take an item off for now.
  // Items are never deleted, so past orders keep their names. Guests see this at /eatout/<hubId>.
  import { invalidate } from "$app/navigation";
  import { addMenuItem, updateMenuItem, type MenuItem, type Result } from "$lib/services/domainApi.js";
  import { minorToInput, randToMinor } from "$lib/menuForm.js";
  import { money } from "$lib/p2pView.js";
  import { menuEnabled } from "@sapps/erp-domain/verticals";
  import { currentVertical, readOnly } from "$stores/hub.js";
  import NotLoaded from "$components/p2i/NotLoaded.svelte";

  let { data }: { data: { result: Result<MenuItem[]> } } = $props();

  const eatery = $derived(menuEnabled($currentVertical));
  const title = $derived(eatery ? "Guest menu" : "Catalogue");
  const help = $derived(
    eatery
      ? "Guests see these items, with these prices, when they order online."
      : "Anyone can find these items, with these prices, in your public catalogue.",
  );

  let name = $state("");
  let price = $state("");
  let category = $state("");
  let description = $state("");
  let busy = $state(false);
  let message: string | null = $state(null);
  let prices: Record<string, string> = $state({});

  const reload = () => invalidate("app:menu");

  async function add(event: SubmitEvent) {
    event.preventDefault();
    const priceMinor = randToMinor(price);
    if (!name.trim() || priceMinor === null) {
      message = "Give the item a name and a price such as 65.00.";
      return;
    }
    busy = true;
    const r = await addMenuItem({ name: name.trim(), priceMinor, description: description.trim(), category: category.trim() || null });
    busy = false;
    if (!r.ok) {
      message = "The Hub did not add the item. Check the fields and try again.";
      return;
    }
    message = `Added ${r.data.name}.`;
    name = price = category = description = "";
    await reload();
  }

  async function setAvailable(item: MenuItem, available: boolean) {
    const r = await updateMenuItem(item.itemId, { available });
    message = r.ok ? `${item.name} is ${available ? "back on" : "off"} the menu.` : "The Hub did not save the change.";
    if (r.ok) await reload();
  }

  async function savePrice(item: MenuItem) {
    const priceMinor = randToMinor(prices[item.itemId] ?? "");
    if (priceMinor === null) {
      message = "A price looks like 65.00.";
      return;
    }
    const r = await updateMenuItem(item.itemId, { priceMinor });
    message = r.ok ? `${item.name} now costs ${money(priceMinor, item.currency)}.` : "The Hub did not save the price.";
    if (r.ok) {
      delete prices[item.itemId];
      await reload();
    }
  }
</script>

<h1 class="text-xl font-semibold">{title}</h1>
<p class="mt-1 text-sm">{help}</p>

{#if message}<p role="status" class="mt-3 text-sm" data-testid="menu-message">{message}</p>{/if}

<div class="mt-4">
  {#if !data.result.ok}
    <NotLoaded reason={data.result.reason} />
  {:else if data.result.data.length === 0}
    <p class="text-sm">No items yet. Add the first one below.</p>
  {:else}
    <table class="w-full text-left text-sm" data-testid="menu-table">
      <caption class="sr-only">Menu items</caption>
      <thead><tr><th scope="col">Item</th><th scope="col">Category</th><th scope="col">Price</th><th scope="col">On the menu</th></tr></thead>
      <tbody>
        {#each data.result.data as item (item.itemId)}
          <tr class="border-t border-slate-200 align-top dark:border-slate-700" data-testid="menu-row" data-item={item.name}>
            <td><span class="font-medium">{item.name}</span>{#if item.description}<br /><span class="text-xs">{item.description}</span>{/if}</td>
            <td>{item.category ?? "–"}</td>
            <td>
              <label class="sr-only" for={`price-${item.itemId}`}>Price of {item.name} in rand</label>
              <input
                id={`price-${item.itemId}`}
                class="w-24 rounded border border-slate-400 px-2 py-1 dark:bg-slate-900"
                inputmode="decimal"
                value={prices[item.itemId] ?? minorToInput(item.priceMinor)}
                oninput={(e) => (prices[item.itemId] = (e.currentTarget as HTMLInputElement).value)}
                disabled={$readOnly}
              />
              {#if prices[item.itemId] !== undefined}
                <button type="button" class="ml-1 rounded border border-blue-700 px-2 py-1 text-xs focus-visible:ring-2 focus-visible:ring-blue-600" onclick={() => savePrice(item)}>Save price</button>
              {/if}
            </td>
            <td>
              <button
                type="button"
                class="rounded border border-slate-400 px-2 py-1 text-xs focus-visible:ring-2 focus-visible:ring-blue-600 disabled:opacity-50"
                aria-pressed={item.available}
                aria-label={`${item.name}: ${item.available ? "on the menu" : "off for now"}`}
                disabled={$readOnly}
                onclick={() => setAvailable(item, !item.available)}
              ><span aria-hidden="true">{item.available ? "✓ " : "– "}</span>{item.available ? "On the menu" : "Off for now"}</button>
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</div>

<form class="mt-6 grid max-w-md gap-2 rounded-md border border-slate-300 p-4 dark:border-slate-600" onsubmit={add} aria-labelledby="add-title">
  <h2 id="add-title" class="font-semibold">Add an item</h2>
  <label class="text-sm">Name <input class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={name} maxlength="100" required disabled={$readOnly} /></label>
  <label class="text-sm">Price in rand <input class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={price} inputmode="decimal" placeholder="65.00" required disabled={$readOnly} /></label>
  <label class="text-sm">Category (optional) <input class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={category} maxlength="50" disabled={$readOnly} /></label>
  <label class="text-sm">Description (optional) <textarea class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={description} maxlength="500" disabled={$readOnly}></textarea></label>
  <button type="submit" class="mt-2 justify-self-start rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white disabled:bg-slate-500 focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2" disabled={$readOnly || busy}>{busy ? "Adding…" : "Add item"}</button>
</form>
