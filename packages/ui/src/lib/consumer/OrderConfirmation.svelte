<script lang="ts">
  // What a guest sees after ordering (REQ-UI-CON-005): the reference to quote, what was ordered, the
  // total, and whether the restaurant has accepted yet, in plain words. Its one link is the guest's
  // own status page; nothing here goes near the Hub's own pages.
  import { statusLink, type GuestReceipt } from "./publicApi.js";
  import { price } from "./cart.js";
  import OrderStatus from "./OrderStatus.svelte";

  let { receipt, hubName, hubId }: { receipt: GuestReceipt; hubName: string; hubId: string } = $props();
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
  <OrderStatus {hubId} token={receipt.statusToken} />
  <p class="mt-2 text-xs">
    To check later, keep <a class="underline" href={statusLink(hubId, receipt.statusToken)} data-testid="status-link">this link</a>.
    Anyone with it can see whether your order was accepted.
  </p>
</section>
