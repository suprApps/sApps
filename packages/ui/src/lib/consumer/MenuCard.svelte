<script lang="ts">
  // One menu item for a guest: name, description, price, and a quantity stepper. An item that is not
  // available says so in words; its buttons are disabled.
  import type { PublicMenuItem } from "./publicApi.js";
  import { MAX_PER_ITEM, price } from "./cart.js";

  let { item, quantity, onchange }: { item: PublicMenuItem; quantity: number; onchange: (delta: number) => void } = $props();
</script>

<article class="flex flex-col rounded-md border border-slate-300 p-3 dark:border-slate-600" data-testid="menu-card" data-item={item.name} aria-labelledby={`item-${item.itemId}`}>
  <h3 id={`item-${item.itemId}`} class="font-semibold">{item.name}</h3>
  {#if item.description}<p class="mt-1 text-sm">{item.description}</p>{/if}
  <p class="mt-2 text-sm font-medium">{price(item.priceMinor, item.currency)}</p>
  {#if !item.available}
    <p class="mt-2 text-sm" data-testid="not-available"><span aria-hidden="true">– </span>Not available right now</p>
  {:else}
    <div class="mt-2 flex items-center gap-2" role="group" aria-label={`How many ${item.name}`}>
      <button type="button" class="h-8 w-8 rounded-md border border-slate-400 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-blue-600" onclick={() => onchange(-1)} disabled={quantity === 0} aria-label={`One less ${item.name}`}>−</button>
      <span class="w-6 text-center" aria-live="polite" data-testid="quantity">{quantity}</span>
      <button type="button" class="h-8 w-8 rounded-md border border-slate-400 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-blue-600" onclick={() => onchange(1)} disabled={quantity >= MAX_PER_ITEM} aria-label={`One more ${item.name}`}>+</button>
    </div>
  {/if}
</article>
