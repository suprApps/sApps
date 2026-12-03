<script lang="ts">
  // VerticalGate — renders content only when the Hub's active vertical matches.
  // TASK-UI-001 / UI steering: "never `if (vertical === 'Farm')` scattered inline"
  // Usage: <VerticalGate vertical="Farm"> ... </VerticalGate>
  import { isModuleEnabled } from "@sapps/erp-domain/verticals";
  import type { Vertical, ErpModule } from "@sapps/shared-schemas";
  import { currentVertical } from "$stores/hub.js";

  export let vertical: Vertical;
  export let module: ErpModule | undefined = undefined;

  $: active = $currentVertical === vertical;
  $: moduleEnabled = module ? isModuleEnabled(vertical, module) : true;
</script>

{#if active && moduleEnabled}
  <slot />
{/if}
