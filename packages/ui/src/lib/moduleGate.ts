// Route guard: an ERP section's routes exist only for a vertical whose rule pack enables its module.
import { error } from "@sveltejs/kit";
import { get } from "svelte/store";
import { isModuleEnabled } from "@sapps/erp-domain/verticals";
import type { ErpModule } from "@sapps/shared-schemas";
import { currentVertical } from "$stores/hub.js";

/** Throws a 403 page when a connected Hub's vertical has no `module`. */
export function requireModule(connected: boolean, module: ErpModule, what: string): void {
  if (connected && !isModuleEnabled(get(currentVertical), module)) error(403, `${what} is not available for this kind of Hub`);
}
