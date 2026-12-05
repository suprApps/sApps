import { defineConfig } from "vitest/config";

// Root config. Test files and aliases live in each package's own vitest.config.ts,
// listed under `projects`; coverage settings must be set here.
export default defineConfig({
  test: {
    projects: [
      "packages/shared-schemas/vitest.config.ts",
      "packages/hub-tenancy/vitest.config.ts",
      "packages/erp-domain/vitest.config.ts",
      "packages/p2p-core/vitest.config.ts",
      "packages/byo-agent/vitest.config.ts",
      "packages/hub-node/vitest.config.ts",
      "packages/seednode/vitest.config.ts",
      "packages/ui/vitest.config.ts",
    ],
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      // The service worker runs only in a browser; ui/e2e/pwa.spec.ts (Playwright) covers it.
      // cli.ts is the process entry point (a few lines over run.ts, which is tested).
      exclude: ["**/*.d.ts", "packages/ui/src/service-worker.ts", "packages/hub-node/src/cli.ts", "packages/seednode/src/cli.ts"],
      reporter: ["text-summary", "lcov", "json-summary"],
      reportsDirectory: "./coverage",
      // Floors a little under the current numbers (about 94%), so a drop fails CI
      // without a one-line change tripping it. Raise them as coverage grows.
      thresholds: { statements: 90, branches: 88, functions: 85, lines: 90 },
    },
  },
});
