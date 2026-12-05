<script lang="ts">
  // VerticalGate: shows its content only when the Hub's vertical allows it.
  // UI steering: "never `if (vertical === 'Farm')` scattered inline"; the rule pack decides.
  //   <VerticalGate module="P2I"> ... </VerticalGate>          the vertical's rule pack enables P2I
  //   <VerticalGate vertical="Farm"> ... </VerticalGate>       only on a Farm Hub
  // Otherwise the `fallback` snippet renders (default: a short "not available" notice).
  import type { Snippet } from "svelte";
  import { isModuleEnabled } from "@sapps/erp-domain/verticals";
  import type { Vertical, ErpModule } from "@sapps/shared-schemas";
  import { currentVertical } from "$stores/hub.js";

  let { vertical, module, children, fallback }: { vertical?: Vertical; module?: ErpModule; children: Snippet; fallback?: Snippet } = $props();

  const allowed = $derived(
    (vertical === undefined || $currentVertical === vertical) && (module === undefined || isModuleEnabled($currentVertical, module))
  );
</script>

{#if allowed}
  {@render children()}
{:else if fallback}
  {@render fallback()}
{:else}
  <p role="status" class="text-sm" data-testid="not-enabled">This part of sApps is not available for your kind of Hub.</p>
{/if}
