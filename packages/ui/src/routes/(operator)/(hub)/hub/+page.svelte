<script lang="ts">
  import { hubName, currentVertical, hubStatus } from "$stores/hub.js";
</script>

<h1 class="text-xl font-semibold">{$hubName || "Hub"}</h1>
<p class="mt-2 text-sm">Vertical: {$currentVertical} · Status: {$hubStatus}</p>
