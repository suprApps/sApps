import { defineConfig } from "vitest/config";
import path from "path";

const src = (pkg: string, file = "index.ts") => path.resolve(__dirname, `../${pkg}/src/${file}`);

export default defineConfig({
  resolve: {
    // Workspace packages resolve to their source, so tests do not need a build.
    alias: [
      { find: /^@sapps\/shared-schemas$/, replacement: src("shared-schemas") },
      { find: /^@sapps\/erp-domain\/projection$/, replacement: src("erp-domain", "shared/projection.ts") },
      { find: /^@sapps\/hub-tenancy\/db$/, replacement: src("hub-tenancy", "db/index.ts") },
      { find: /^@sapps\/hub-tenancy$/, replacement: src("hub-tenancy") },
      // Test-only: real Ed25519 keys for the secret store key.
      { find: /^@sapps\/p2p-core-src\/(.*)$/, replacement: path.resolve(__dirname, "../p2p-core/src/$1") },
    ],
  },
  test: {
    include: ["tests/**/*.test.ts"],
    pool: "forks",
  },
});
