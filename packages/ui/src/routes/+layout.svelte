<script lang="ts">
  import type { Snippet } from "svelte";
  import "../app.css";
  import { installTestHooks } from "$lib/testHooks.js";

  let { children }: { children: Snippet } = $props();
  // Only the e2e build (vite build --mode e2e) exposes the stores to Playwright.
  if (import.meta.env.MODE === "e2e") installTestHooks();
</script>

{@render children()}
