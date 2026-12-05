<script lang="ts">
  import { page } from "$app/state";
</script>

<main class="p-4">
  <h1 class="text-xl font-semibold">{page.status === 403 ? "Not available" : page.status === 404 ? "Not found" : "Something went wrong"}</h1>
  <p role="alert" class="mt-2 text-sm" data-testid="error-message">{page.error?.message ?? ""}</p>
  <p class="mt-4 text-sm"><a class="underline" href="/hub">Back to the Hub</a></p>
</main>
