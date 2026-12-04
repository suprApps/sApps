import { defineConfig } from "vite";
import { sveltekit } from "@sveltejs/kit/vite";
import adapter from "@sveltejs/adapter-static";
import tailwindcss from "@tailwindcss/vite";

// SvelteKit 3 takes its config here (svelte.config.* is no longer read).
export default defineConfig({
  plugins: [
    tailwindcss(),
    sveltekit({
      // Static SPA: the Hub serves these files locally; no SSR server.
      adapter: adapter({ pages: "build", assets: "build", fallback: "index.html", precompress: false }),
      alias: {
        $lib: "./src/lib",
        $components: "./src/lib/components",
        $stores: "./src/lib/stores",
      },
    }),
  ],
  server: { host: "127.0.0.1" },
  preview: { host: "127.0.0.1" },
});
