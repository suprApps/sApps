import { defineWorkspace } from "vitest/config";

export default defineWorkspace([
  "packages/shared-schemas/vitest.config.ts",
  "packages/hub-tenancy/vitest.config.ts",
  "packages/erp-domain/vitest.config.ts",
]);
