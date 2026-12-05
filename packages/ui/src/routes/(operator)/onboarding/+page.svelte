<script lang="ts">
  // Onboarding wizard (TASK-UI-013, REQ-UI-HUB-003): 1 kind of Hub (shown, set in the Hub config),
  // 2 one seat block (waits for the Seednode's confirmation), 3 activate. Step 3 stays disabled until
  // the seat block is confirmed; nothing unlocks early.
  import { goto } from "$app/navigation";
  import { activateHub, buySeatBlock, type Onboarding, type OnboardingResult } from "$lib/services/tenancyApi.js";
  import { canActivate, modulesFor, stepError, VERTICAL_LABEL, type Step } from "$lib/onboarding.js";
  import { hubStatus } from "$stores/hub.js";

  let { data }: { data: { name: string | null; result: OnboardingResult<Onboarding> } } = $props();

  let info: Onboarding | null = $state(null);
  let step: Step = $state(1);
  let waiting = $state(false);
  let activating = $state(false);
  let error: string | null = $state(null);
  let heading: HTMLHeadingElement | undefined = $state();

  $effect.pre(() => {
    if (data.result.ok && info === null) {
      info = data.result.data;
      if (info.seatBlocksPurchased > 0) step = 3;
    }
  });

  async function go(to: Step) {
    error = null;
    step = to;
    await Promise.resolve();
    heading?.focus();
  }

  async function buy() {
    if (!info || waiting) return;
    waiting = true;
    error = null;
    const r = await buySeatBlock();
    waiting = false;
    if (r.ok) info = { ...info, seatBlocksPurchased: r.data.seatBlocksPurchased, purchasePending: false };
    else error = stepError(r.code);
  }

  async function activate() {
    if (!info || !canActivate(info) || activating) return;
    activating = true;
    error = null;
    const r = await activateHub();
    activating = false;
    if (!r.ok) {
      error = stepError(r.code);
      return;
    }
    hubStatus.set("active");
    await goto("/hub", { replaceState: true });
  }

  const STEPS: { n: Step; label: string }[] = [
    { n: 1, label: "Kind of Hub" },
    { n: 2, label: "Seats" },
    { n: 3, label: "Activate" },
  ];
</script>

<main class="mx-auto max-w-xl p-4 text-slate-900 dark:text-slate-100">
  <h1 class="text-xl font-semibold">Set up {data.name ?? "your Hub"}</h1>

  {#if !data.result.ok}
    <p role="alert" class="mt-3 text-sm" data-testid="onboarding-error">{stepError(data.result.code)}</p>
  {:else if info}
    <ol class="mt-4 flex gap-2 text-sm" aria-label="Setup steps">
      {#each STEPS as s (s.n)}
        <li
          aria-current={step === s.n ? "step" : undefined}
          class="flex-1 rounded-md border px-2 py-1 aria-[current=step]:border-blue-700 aria-[current=step]:font-semibold"
          data-testid={`step-${s.n}`}
        >
          {s.n}. {s.label}{#if s.n === 2 && info.seatBlocksPurchased > 0}<span aria-hidden="true"> ✓</span><span class="sr-only"> (done)</span>{/if}
        </li>
      {/each}
    </ol>

    <section class="mt-4 rounded-md border border-slate-300 p-4 dark:border-slate-600" aria-labelledby="step-title">
      {#if step === 1}
        <h2 id="step-title" tabindex="-1" bind:this={heading} class="text-lg font-semibold">Kind of Hub</h2>
        <p class="mt-2 text-sm">This Hub is a <strong data-testid="vertical">{VERTICAL_LABEL[info.vertical]}</strong>. It gets:</p>
        <ul class="mt-1 list-disc pl-6 text-sm" data-testid="vertical-modules">
          {#each modulesFor(info.vertical) as m (m)}<li>{m}</li>{/each}
        </ul>
        <p class="mt-2 text-xs">The kind of Hub is set in <code>hub.config.json</code>. To change it, edit that file and restart the Hub.</p>
        <button type="button" class="mt-4 rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2" onclick={() => go(2)}>Next: seats</button>
      {:else if step === 2}
        <h2 id="step-title" tabindex="-1" bind:this={heading} class="text-lg font-semibold">Seats</h2>
        <p class="mt-2 text-sm">One seat block is up to {info.seatsPerBlock} users for R {info.blockPriceZAR} a month. A Seednode must confirm it before the seats unlock.</p>
        {#if info.seatBlocksPurchased > 0}
          <p role="status" class="mt-3 text-sm font-medium" data-testid="seats-confirmed"><span aria-hidden="true">✓ </span>Confirmed: {info.seatBlocksPurchased * info.seatsPerBlock} seats.</p>
        {:else if waiting || info.purchasePending}
          <p role="status" class="mt-3 flex items-center gap-2 text-sm" data-testid="seats-waiting">
            <span class="inline-block h-4 w-4 animate-spin rounded-full border-2 border-blue-700 border-t-transparent motion-reduce:animate-none" aria-hidden="true"></span>
            Waiting for confirmation…
          </p>
        {:else}
          {#if !info.seednodeConfigured}
            <p class="mt-3 rounded-md border border-amber-600 px-3 py-2 text-sm" data-testid="no-seednode">No Seednode is set up for this Hub, so seats cannot be confirmed yet.</p>
          {/if}
          <button type="button" class="mt-3 rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-slate-500 focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2" disabled={!info.seednodeConfigured} onclick={buy}>Buy 1 seat block</button>
        {/if}
        <div class="mt-4 flex gap-2">
          <button type="button" class="rounded-md border border-slate-400 px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-blue-600" onclick={() => go(1)}>Back</button>
          <button type="button" class="rounded-md border border-slate-400 px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-blue-600" onclick={() => go(3)}>Next: activate</button>
        </div>
      {:else}
        <h2 id="step-title" tabindex="-1" bind:this={heading} class="text-lg font-semibold">Activate</h2>
        {#if canActivate(info)}
          <p class="mt-2 text-sm">Activating starts billing and opens the Hub to its users.</p>
        {:else}
          <p class="mt-2 text-sm" id="activate-why" data-testid="activate-why">Activate needs a confirmed seat block. Go back to Seats first.</p>
        {/if}
        <div class="mt-4 flex gap-2">
          <button type="button" class="rounded-md border border-slate-400 px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-blue-600" onclick={() => go(2)}>Back</button>
          <button
            type="button"
            class="rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-slate-500 focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
            disabled={!canActivate(info) || activating}
            aria-describedby={canActivate(info) ? undefined : "activate-why"}
            onclick={activate}
          >{activating ? "Activating…" : "Activate Hub"}</button>
        </div>
      {/if}
      {#if error}
        <p role="alert" class="mt-3 rounded-md border border-red-700 px-3 py-2 text-sm text-red-800 dark:text-red-200" data-testid="step-error">{error}</p>
      {/if}
    </section>
  {/if}
</main>
