// Order-to-Cash view helpers (TASK-UI-023). The one place where the vertical decides how sales read:
// a Real Estate Hub sells leases (O2C rule pack "lease"), so its list is "Leases" with lease columns.
// Components never test the vertical; they render the layout this returns. Pure, unit-tested.
import type { Vertical } from "@sapps/shared-schemas";
import type { Amendment, SalesOrderSummary } from "./services/domainApi.js";
import { money } from "./p2pView.js";

export type SalesLayout = { title: string; noun: string; lease: boolean };

const LEASE_VERTICALS: ReadonlySet<Vertical> = new Set<Vertical>(["RealEstate"]);

export function salesLayout(vertical: Vertical): SalesLayout {
  return LEASE_VERTICALS.has(vertical)
    ? { title: "Leases", noun: "Lease", lease: true }
    : { title: "Sales orders", noun: "Order", lease: false };
}

export const SALES_STATUS_LABEL: Record<SalesOrderSummary["status"], string> = {
  draft: "Draft", confirmed: "Confirmed", dispatched: "Dispatched", invoiced: "Invoiced", paid: "Paid", cancelled: "Cancelled",
};

/** "2027-01-01" as is; anything longer cut to the date. */
export const day = (iso: string): string => iso.slice(0, 10);

/** An amendment's old and new value in words: money for a price, a number for a quantity. */
export function amendmentValues(a: Amendment, currency: string): { field: string; from: string; to: string } {
  if (a.field === "price") return { field: "Unit price", from: money(a.oldValue, currency), to: money(a.newValue, currency) };
  return { field: "Quantity", from: String(a.oldValue), to: String(a.newValue) };
}
