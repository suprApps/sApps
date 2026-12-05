// Onboarding wizard words and rules (TASK-UI-013). Pure, unit-tested; the page renders what these return.
import { enabledModules } from "@sapps/erp-domain/verticals";
import type { ErpModule, Vertical } from "@sapps/shared-schemas";
import type { Onboarding } from "./services/tenancyApi.js";

export const VERTICAL_LABEL: Record<Vertical, string> = {
  Reseller: "Reseller", Manufacturer: "Manufacturer", Farm: "Farm", Eatery: "Eatery", Workshop: "Workshop", RealEstate: "Real estate",
};

export const MODULE_LABEL: Record<ErpModule, string> = {
  P2I: "Plan to inventory", BOM: "Bills of materials", P2P: "Purchasing", O2C: "Sales", SupplyChain: "Supply chain",
};

/** What this kind of Hub gets, from its rule pack. */
export const modulesFor = (vertical: Vertical): string[] => enabledModules(vertical).map((m) => MODULE_LABEL[m]);

export type Step = 1 | 2 | 3;

/** Step 3 opens only once a seat block is confirmed by the Seednode. */
export const canActivate = (o: Pick<Onboarding, "seatBlocksPurchased">): boolean => o.seatBlocksPurchased > 0;

/** Plain words for a refused step. */
export function stepError(code: string): string {
  switch (code) {
    case "NO_SEEDNODE": return "No Seednode is set up for this Hub, so seats cannot be confirmed yet. Nothing was charged.";
    case "ACK_TIMEOUT": return "The Seednode did not confirm in time. No seats were added and nothing was charged. Try again.";
    case "ACK_REJECTED": return "The Seednode refused the purchase. No seats were added.";
    case "PURCHASE_IN_PROGRESS": return "A purchase is already waiting for confirmation.";
    case "ALREADY_HAS_SEATS": return "This Hub already has a seat block.";
    case "SEAT_BLOCK_REQUIRED": return "Buy a seat block first.";
    case "NOT_ALLOWED": return "Only the Hub's owner or an admin can do this.";
    case "NOT_DRAFT": return "This Hub is already set up.";
    case "not-connected": return "Not connected to a Hub.";
    default: return "The Hub could not do this. Try again in a moment.";
  }
}
