// Hub navigation: TASK-UI-011. The one place where the vertical decides which ERP sections show.
// Components never test the vertical themselves; they render what navItemsFor returns.
import { isModuleEnabled, menuEnabled, reservationsEnabled } from "@sapps/erp-domain/verticals";
import type { ErpModule, Vertical } from "@sapps/shared-schemas";

export type NavItem = { label: string; href: string; module: ErpModule | null; onlyFor?: (vertical: Vertical) => boolean };

const ITEMS: readonly NavItem[] = [
  { label: "Overview", href: "/hub", module: null },
  { label: "Plan to inventory", href: "/hub/p2i/plans", module: "P2I" },
  { label: "Bills of materials", href: "/hub/bom", module: "BOM" },
  { label: "Purchasing", href: "/hub/p2p", module: "P2P" },
  { label: "Sales", href: "/hub/o2c", module: "O2C" },
  { label: "Guest menu", href: "/hub/menu", module: null, onlyFor: menuEnabled },
  { label: "Catalogue", href: "/hub/menu", module: null, onlyFor: (v) => !menuEnabled(v) },
  { label: "Reservations", href: "/hub/reservations", module: null, onlyFor: reservationsEnabled },
  { label: "Supply chain", href: "/hub/supply-chain", module: "SupplyChain" },
  { label: "Agent", href: "/hub/agent", module: null },
];

/** The menu for a Hub of this vertical: items without a module always, others when the rule pack enables them. */
export function navItemsFor(vertical: Vertical): NavItem[] {
  return ITEMS.filter((i) => (i.module === null || isModuleEnabled(vertical, i.module)) && (i.onlyFor?.(vertical) ?? true));
}

/** Where a Hub in this lifecycle status may go: draft to onboarding, terminated to the closed page. */
export function routeForStatus(status: string): "/onboarding" | "/closed" | null {
  if (status === "draft") return "/onboarding";
  if (status === "terminated") return "/closed";
  return null;
}
