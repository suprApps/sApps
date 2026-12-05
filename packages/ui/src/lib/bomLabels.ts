// How each BOM variant is named and what its headline figure is (design.md, <BOMTree>).
import type { BomSummary, BomView } from "./services/domainApi.js";

export const VARIANT_LABEL: Record<BomSummary["variant"], string> = {
  Standard: "Bill of Materials",
  Recipe: "Recipe",
  JobCard: "Job Card",
};

/**
 * Rand with cents, e.g. "R 1 234.50". Formatted by hand: the en-ZA locale
 * gives "120,00" in some engines and "120.00" in others.
 */
export function rand(value: number): string {
  const [whole, cents] = Math.abs(value).toFixed(2).split(".");
  const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return `${value < 0 ? "-" : ""}R ${grouped}.${cents}`;
}

/** The one figure shown at the top: total cost, portion cost, or labour time. */
export function headline(bom: Pick<BomView, "variant" | "totalCost" | "portionCost" | "labourMinutes">): { label: string; value: string; testId: string } {
  if (bom.variant === "Recipe") return { label: "Portion cost", value: bom.portionCost === null ? "Not set (no portion count)" : rand(bom.portionCost), testId: "portion-cost" };
  if (bom.variant === "JobCard") return { label: "Labour time", value: `${bom.labourMinutes ?? 0} min`, testId: "labour-minutes" };
  return { label: "Total cost", value: rand(bom.totalCost), testId: "total-cost" };
}
