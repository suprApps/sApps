<script lang="ts">
  // One BOM node. An assembly is a <details> (Tab to its summary, Enter or Space opens and closes);
  // a part is a plain line. Recursive: renders its children with itself.
  import type { BomTreeNode } from "$lib/services/domainApi.js";
  import { rand } from "$lib/bomLabels.js";
  import BOMNode from "./BOMNode.svelte";

  // hideCost: this node's own cost is not shown (the root of a recipe or job card, whose cost is the raw total).
  let { node, open = false, hideCost = false }: { node: BomTreeNode; open?: boolean; hideCost?: boolean } = $props();
</script>

{#snippet line()}
  <span class="font-medium">{node.componentId}</span>
  <span>× {node.quantity} {node.unit}</span>
  {#if node.labourMinutes !== undefined}<span class="text-xs">{node.labourMinutes} min each</span>{/if}
  {#if node.unpriced}
    <span class="rounded border border-amber-600 px-1 text-xs text-amber-900 dark:text-amber-200"><span aria-hidden="true">?</span> No price</span>
  {:else if !hideCost}
    <span class="ml-auto tabular-nums" data-testid="node-cost">{rand(node.cost)}</span>
  {/if}
  {#if node.substituted}<span class="text-xs">(substitute price)</span>{/if}
{/snippet}

{#if node.children.length > 0}
  <details {open} class="ml-4" data-testid="bom-node" data-component={node.componentId}>
    <summary class="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 focus-visible:ring-2 focus-visible:ring-blue-600">{@render line()}</summary>
    <ul class="border-l border-slate-300 pl-2 dark:border-slate-600">
      {#each node.children as child (child.nodeId)}
        <li><BOMNode node={child} /></li>
      {/each}
    </ul>
  </details>
{:else}
  <div class="ml-4 flex items-center gap-2 px-1 py-0.5" data-testid="bom-node" data-component={node.componentId}>{@render line()}</div>
{/if}
