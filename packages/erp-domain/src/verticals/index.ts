// Vertical rule pack loader — returns the enabled module set for a given vertical
// TASK-ERP-001 (vertical gating at application boundary)
export { VERTICAL_MODULES, type Vertical } from "@sapps/shared-schemas";

import { VERTICAL_MODULES, type Vertical, type ErpModule } from "@sapps/shared-schemas";

/** Returns the set of ERP modules enabled for a vertical (excludes falsy entries). */
export function enabledModules(vertical: Vertical): (ErpModule | "partial")[] {
  const pack = VERTICAL_MODULES[vertical];
  return Object.entries(pack)
    .filter(([, v]) => v)
    .map(([mod, v]) => (v === "partial" ? `${mod as ErpModule}` : (mod as ErpModule)));
}

/** Returns true if the given module is at least partially enabled for the vertical. */
export function isModuleEnabled(vertical: Vertical, module: ErpModule): boolean {
  return !!(VERTICAL_MODULES[vertical] as Record<string, unknown>)[module];
}
