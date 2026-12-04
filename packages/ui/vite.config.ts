import { defineConfig } from "vite";
import { sveltekit } from "@sveltejs/kit/vite";
import adapter from "@sveltejs/adapter-static";
import tailwindcss from "@tailwindcss/vite";

// SvelteKit 3 takes its config here (svelte.config.* is no longer read).
// The offline shell is SvelteKit's own service worker (src/service-worker.ts): vite-plugin-pwa runs
// outside SvelteKit's client build here and sees none of the app's files.
export default defineConfig({
  plugins: [
    tailwindcss(),
    sveltekit({
      // Static SPA: the Hub serves these files locally; no SSR server.
      adapter: adapter({ pages: "build", assets: "build", fallback: "index.html", precompress: false }),
      // Absolute asset URLs: the one shell page is served for every route, so "./_app" would break at /hub/agent.
      paths: { relative: false },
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
