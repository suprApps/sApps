// TASK-UI-010: may this kind of Hub use this module, at this level?
// The levels come from the ERP rule pack (erp-domain `moduleAccess`), never from checks in a route.
//   "any"     the module is on at all (partial or full)
//   "partial" the same as "any": at least the partial set of features
//   "full"    only a vertical that has every feature of the module
import { moduleAccess } from "@sapps/erp-domain/verticals";
import type { ErpModule, Vertical } from "@sapps/shared-schemas";

export type MinAccess = "full" | "partial" | "any";

export function canAccess(vertical: Vertical, module: ErpModule, minAccess: MinAccess = "any"): boolean {
  const access = moduleAccess(vertical, module);
  return minAccess === "full" ? access === "full" : access !== "none";
}
