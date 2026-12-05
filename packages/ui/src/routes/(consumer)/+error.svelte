<script lang="ts">
  // Consumer error page: plain words, no link into any Hub admin route.
  import { page } from "$app/state";
</script>

<h1 class="text-xl font-semibold">{page.status === 404 ? "Not found" : "Something went wrong"}</h1>
<p role="alert" class="mt-2 text-sm" data-testid="error-message">{page.status === 404 ? "This page does not exist." : "Please try again in a moment."}</p>
