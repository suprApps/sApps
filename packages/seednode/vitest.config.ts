import { defineConfig } from "vitest/config";
import path from "path";

const src = (pkg: string, file = "index.ts") => path.resolve(__dirname, `../${pkg}/src/${file}`);

export default defineConfig({
  resolve: {
    // Workspace packages resolve to their source, so tests do not need a build.
    alias: [
      { find: /^@sapps\/shared-schemas$/, replacement: src("shared-schemas") },
      { find: /^@sapps\/p2p-core$/, replacement: src("p2p-core") },
    ],
  },
  test: {
    include: ["tests/**/*.test.ts"],
    // The keystore derives a key with PBKDF2 (600,000 rounds), about a second per test.
    testTimeout: 30_000,
  },
});
