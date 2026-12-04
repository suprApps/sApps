import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import path from "path";

const src = (p: string) => path.resolve(__dirname, "src", p);

export default defineConfig({
  // Components are compiled for the server and rendered to HTML with svelte/server: no browser needed.
  plugins: [svelte({ configFile: false })],
  resolve: {
    alias: [
      { find: /^\$stores\/(.*)$/, replacement: src("lib/stores/$1") },
      { find: /^\$components\/(.*)$/, replacement: src("lib/components/$1") },
      { find: /^\$lib\/(.*)$/, replacement: src("lib/$1") },
      { find: /^@sapps\/shared-schemas$/, replacement: path.resolve(__dirname, "../shared-schemas/src/index.ts") },
      { find: /^@sapps\/erp-domain\/verticals$/, replacement: path.resolve(__dirname, "../erp-domain/src/verticals/index.ts") },
    ],
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
  },
});
