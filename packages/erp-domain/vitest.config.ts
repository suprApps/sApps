import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  resolve: {
    alias: {
      "@sapps/shared-schemas": path.resolve(__dirname, "../shared-schemas/src/index.ts"),
      // Test-only: the routing test drives the real p2p-core dispatch pipeline.
      "@sapps/p2p-core-src": path.resolve(__dirname, "../p2p-core/src"),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
  },
});
