import { defineConfig } from "vitest/config";
import path from "path";

const src = (pkg: string, file = "index.ts") => path.resolve(__dirname, `../${pkg}/src/${file}`);

export default defineConfig({
  resolve: {
    // Workspace packages resolve to their source, so tests do not need a build.
    alias: [
      { find: /^@sapps\/shared-schemas$/, replacement: src("shared-schemas") },
      { find: /^@sapps\/p2p-core$/, replacement: src("p2p-core") },
      { find: /^@sapps\/erp-domain\/db$/, replacement: src("erp-domain", "db/index.ts") },
      { find: /^@sapps\/erp-domain\/projection$/, replacement: src("erp-domain", "shared/projection.ts") },
      { find: /^@sapps\/erp-domain$/, replacement: src("erp-domain") },
      { find: /^@sapps\/hub-tenancy\/db$/, replacement: src("hub-tenancy", "db/index.ts") },
      { find: /^@sapps\/hub-tenancy$/, replacement: src("hub-tenancy") },
      { find: /^@sapps\/byo-agent$/, replacement: src("byo-agent") },
      { find: /^@sapps\/seednode$/, replacement: src("seednode") },
    ],
  },
  test: {
    include: ["tests/**/*.test.ts"],
    // Each test derives a key with PBKDF2 (600,000 rounds), which takes about a second.
    testTimeout: 30_000,
  },
});
