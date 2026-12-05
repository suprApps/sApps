<script lang="ts">
  // VerticalGate: shows its content only when the Hub's vertical allows it.
  // UI steering: "never `if (vertical === 'Farm')` scattered inline"; the rule pack decides.
  //   <VerticalGate module="P2I"> ... </VerticalGate>          the vertical's rule pack enables P2I
  //   <VerticalGate module="BOM" minAccess="full"> ... </VerticalGate>   only where BOM is fully on
  //   <VerticalGate vertical="Farm"> ... </VerticalGate>       only on a Farm Hub
  // Otherwise the `fallback` snippet renders (default: a short "not available" notice).
  import type { Snippet } from "svelte";
  import type { Vertical, ErpModule } from "@sapps/shared-schemas";
  import { currentVertical } from "$stores/hub.js";
  import { canAccess, type MinAccess } from "$lib/utils/verticalGate.js";

  let {
    vertical,
    module,
    minAccess = "any",
    children,
    fallback,
  }: { vertical?: Vertical; module?: ErpModule; minAccess?: MinAccess; children: Snippet; fallback?: Snippet } = $props();

  const allowed = $derived(
    (vertical === undefined || $currentVertical === vertical) && (module === undefined || canAccess($currentVertical, module, minAccess))
  );
</script>

{#if allowed}
  {@render children()}
{:else if fallback}
  {@render fallback()}
{:else}
  <p role="status" class="text-sm" data-testid="not-enabled">This part of sApps is not available for your kind of Hub.</p>
{/if}
