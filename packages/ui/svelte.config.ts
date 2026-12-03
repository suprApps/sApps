import adapter from "@sveltejs/adapter-static";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import type { Config } from "@sveltejs/kit";

const config: Config = {
  preprocess: vitePreprocess(),
  kit: {
    // Static adapter: Hub runs locally, no SSR needed.
    adapter: adapter({
      pages: "build",
      assets: "build",
      fallback: "index.html", // SPA fallback
      precompress: false,
    }),
    // No server-side rendering; all rendering is client-side
    alias: {
      $lib: "./src/lib",
      $components: "./src/lib/components",
      $stores: "./src/lib/stores",
    },
  },
};

export default config;
