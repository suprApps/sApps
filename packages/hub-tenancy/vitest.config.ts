import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  resolve: {
    alias: {
      "@sapps/shared-schemas": path.resolve(__dirname, "../shared-schemas/src/index.ts"),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    // Allow drizzle/better-sqlite3 native module in tests
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
  },
});
