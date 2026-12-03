import { defineConfig } from "vitest/config";

// Root config. Test files and aliases live in each package's own vitest.config.ts
// (listed in vitest.workspace.ts); coverage settings must be set here.
export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      exclude: ["**/*.d.ts"],
      reporter: ["text-summary", "lcov", "json-summary"],
      reportsDirectory: "./coverage",
      // Floors a little under the current numbers (about 94%), so a drop fails CI
      // without a one-line change tripping it. Raise them as coverage grows.
      thresholds: { statements: 90, branches: 88, functions: 85, lines: 90 },
    },
  },
});
