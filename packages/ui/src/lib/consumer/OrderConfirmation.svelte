<script lang="ts">
  // What a guest sees after ordering (REQ-UI-CON-005): the reference to quote, what was ordered, and
  // the total, in plain words. It links nowhere near the Hub's own pages.
  import type { GuestReceipt } from "./publicApi.js";
  import { price } from "./cart.js";

  let { receipt, hubName }: { receipt: GuestReceipt; hubName: string } = $props();
</script>

<section aria-labelledby="confirm-title" class="rounded-md border-2 border-green-700 p-4" data-testid="order-confirmation">
  <h2 id="confirm-title" class="text-lg font-semibold"><span aria-hidden="true">✓ </span>Order sent to {hubName}</h2>
  <p class="mt-2 text-sm">Your reference is <strong class="text-base" data-testid="order-reference">{receipt.reference}</strong>. Quote it when you collect or call.</p>
  <ul class="mt-3 text-sm">
    {#each receipt.lines as line, i (i)}
      <li>{line.quantity} × {line.name}: {price(line.lineTotalMinor, receipt.currency)}</li>
    {/each}
  </ul>
  <p class="mt-2 text-sm font-semibold" data-testid="order-total">Total {price(receipt.totalMinor, receipt.currency)}</p>
  <p class="mt-2 text-xs">The restaurant will confirm your order.</p>
</section>
