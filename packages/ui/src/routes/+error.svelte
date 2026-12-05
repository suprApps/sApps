<script lang="ts">
  // Fallback error page for anything outside both groups. Says nothing about any Hub.
  import { page } from "$app/state";
</script>

<main class="p-4">
  <h1 class="text-xl font-semibold">{page.status === 404 ? "Not found" : "Something went wrong"}</h1>
  <p role="alert" class="mt-2 text-sm" data-testid="error-message">{page.status === 404 ? "There is no page at this address." : "Please try again in a moment."}</p>
</main>
