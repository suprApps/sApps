import { defineConfig, devices } from "@playwright/test";

// Builds the app in e2e mode (test hook on) and serves it on localhost only.
export default defineConfig({
  testDir: "e2e",
  // Text snapshots (consumer privacy suite) are the same on every OS: no platform suffix.
  snapshotPathTemplate: "{testDir}/__snapshots__/{testFileName}/{arg}{ext}",
  timeout: 30_000,
  retries: process.env["CI"] ? 1 : 0,
  workers: 1,
  use: { baseURL: "http://127.0.0.1:4173", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "pnpm exec vite build --mode e2e && pnpm exec vite preview --host 127.0.0.1 --port 4173 --strictPort",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: !process.env["CI"],
    timeout: 180_000,
  },
});
