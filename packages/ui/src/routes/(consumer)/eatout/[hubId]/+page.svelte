<script lang="ts">
  // EatOut (TASK-UI-031, REQ-UI-CON-002/004/005): a restaurant's public menu, the guest's choices,
  // name and phone, and the confirmation with a reference. Reads only the Hub's public endpoints.
  import { submitGuestOrder, type GuestReceipt, type PublicMenu, type PublicResult } from "$lib/consumer/publicApi.js";
  import { byCategory, cartSummary, changeQuantity, price, validPhone, type Cart } from "$lib/consumer/cart.js";
  import MenuCard from "$lib/consumer/MenuCard.svelte";
  import OrderConfirmation from "$lib/consumer/OrderConfirmation.svelte";

  let { data }: { data: { hubId: string; menu: PublicResult<PublicMenu> } } = $props();

  let cart: Cart = $state({});
  let guestName = $state("");
  let guestPhone = $state("");
  let note = $state("");
  let sending = $state(false);
  let problem: string | null = $state(null);
  let receipt: GuestReceipt | null = $state(null);

  const items = $derived(data.menu.ok ? data.menu.data.items : []);
  const summary = $derived(cartSummary(cart, items));

  const WHY = {
    closed: "This restaurant is not taking orders online right now.",
    busy: "Too many orders at once. Please wait a minute and try again.",
    refused: "The restaurant could not take this order.",
    failed: "Something went wrong. Please try again in a moment.",
  } as const;

  async function placeOrder(event: SubmitEvent) {
    event.preventDefault();
    problem = null;
    if (summary.count === 0) return void (problem = "Choose at least one item.");
    if (!guestName.trim()) return void (problem = "Please give your name.");
    if (!validPhone(guestPhone)) return void (problem = "Please give a phone number the restaurant can call.");
    sending = true;
    const r = await submitGuestOrder(data.hubId, {
      guestName: guestName.trim(), guestPhone: guestPhone.trim(), ...(note.trim() ? { note: note.trim() } : {}),
      lines: summary.lines.map((l) => ({ itemId: l.item.itemId, quantity: l.quantity })),
    });
    sending = false;
    if (r.ok) {
      receipt = r.data;
      cart = {};
    } else {
      problem = r.why === "refused" && r.reason ? `${WHY.refused} ${r.reason}.` : WHY[r.why];
    }
  }
</script>

{#if !data.menu.ok}
  <h1 class="text-xl font-semibold">EatOut</h1>
  <p role="alert" class="mt-2 text-sm" data-testid="menu-unavailable">{WHY[data.menu.why]}</p>
{:else if receipt}
  <OrderConfirmation {receipt} hubName={data.menu.data.hub.name} hubId={data.hubId} />
{:else}
  <h1 class="text-xl font-semibold">{data.menu.data.hub.name}</h1>
  <p class="mt-1 text-sm">Choose what you would like, then send your order. Or <a class="underline" href={`/eatout/${data.hubId}/book`} data-testid="book-link">book a table</a>.</p>

  {#if items.length === 0}
    <p class="mt-4 text-sm">The menu is empty right now.</p>
  {/if}
  {#each byCategory(items) as group (group.category)}
    <section class="mt-4" aria-labelledby={`cat-${group.category}`}>
      <h2 id={`cat-${group.category}`} class="text-lg font-semibold">{group.category}</h2>
      <div class="mt-2 grid gap-3 sm:grid-cols-2">
        {#each group.items as item (item.itemId)}
          <MenuCard {item} quantity={cart[item.itemId] ?? 0} onchange={(d) => (cart = changeQuantity(cart, item, d))} />
        {/each}
      </div>
    </section>
  {/each}

  <!-- novalidate: the page's own messages say what is missing, in words, instead of the browser's pop-up. -->
  <form class="mt-6 grid max-w-md gap-2 rounded-md border border-slate-300 p-4 dark:border-slate-600" onsubmit={placeOrder} aria-labelledby="order-title" data-testid="order-form" novalidate>
    <h2 id="order-title" class="text-lg font-semibold">Your order</h2>
    {#if summary.count === 0}
      <p class="text-sm">Nothing chosen yet.</p>
    {:else}
      <ul class="text-sm" data-testid="order-lines">
        {#each summary.lines as l (l.item.itemId)}<li>{l.quantity} × {l.item.name}: {price(l.totalMinor, l.item.currency)}</li>{/each}
      </ul>
      <p class="text-sm font-semibold" data-testid="order-preview-total">Total {price(summary.totalMinor, "ZAR")}</p>
    {/if}
    <label class="text-sm">Your name <input class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={guestName} maxlength="80" autocomplete="name" required /></label>
    <label class="text-sm">Phone number <input class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={guestPhone} maxlength="20" inputmode="tel" autocomplete="tel" required /></label>
    <label class="text-sm">Note for the restaurant (optional) <input class="mt-1 w-full rounded border border-slate-400 px-2 py-1 dark:bg-slate-900" bind:value={note} maxlength="200" /></label>
    {#if problem}<p role="alert" class="text-sm text-red-800 dark:text-red-300" data-testid="order-problem">{problem}</p>{/if}
    <button type="submit" class="mt-2 justify-self-start rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white disabled:bg-slate-500 focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2" disabled={sending}>{sending ? "Sending…" : "Place order"}</button>
    <p class="text-xs">Your name and number go only to this restaurant.</p>
  </form>
{/if}
