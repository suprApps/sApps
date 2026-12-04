<script lang="ts">
  // Navigation for the Hub. Which ERP sections show is decided by navItemsFor (lib/nav.ts), from
  // the vertical's rule pack; this component only renders the list.
  import { currentVertical } from "$stores/hub.js";
  import { navItemsFor } from "$lib/nav.js";

  let { current = "" }: { current?: string } = $props();
  const items = $derived(navItemsFor($currentVertical));
</script>

<nav aria-label="Hub sections" class="flex flex-col gap-1 border-r border-slate-200 bg-slate-50 p-2 dark:border-slate-700 dark:bg-slate-900">
  <ul class="flex flex-col gap-1">
    {#each items as item (item.href)}
      <li>
        <a
          href={item.href}
          aria-current={current === item.href ? "page" : undefined}
          class="block rounded-md px-3 py-2 text-sm text-slate-800 hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 aria-[current=page]:bg-blue-700 aria-[current=page]:text-white dark:text-slate-100 dark:hover:bg-slate-700"
          data-nav={item.module ?? item.label}
        >
          {item.label}
        </a>
      </li>
    {/each}
  </ul>
</nav>
