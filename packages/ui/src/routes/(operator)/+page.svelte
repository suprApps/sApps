<script lang="ts">
  import { goto } from "$app/navigation";
  import { onMount } from "svelte";

  onMount(() => {
    void goto("/hub", { replaceState: true });
  });
</script>

<p class="p-4 text-sm"><a class="underline" href="/hub">Open the Hub</a></p>
