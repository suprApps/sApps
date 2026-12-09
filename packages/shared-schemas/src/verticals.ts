import { z } from "zod";

export const VERTICALS = [
  "Reseller",
  "Manufacturer",
  "Farm",
  "Eatery",
  "Workshop",
  "RealEstate",
] as const;

export const VerticalSchema = z.enum(VERTICALS);
export type Vertical = z.infer<typeof VerticalSchema>;

export const ERP_MODULES = ["P2I", "BOM", "P2P", "O2C", "SupplyChain"] as const;
export const ErpModuleSchema = z.enum(ERP_MODULES);
export type ErpModule = z.infer<typeof ErpModuleSchema>;

/** Which ERP modules each vertical enables. Used by VerticalGate and rule pack loading. */
export const VERTICAL_MODULES: Record<Vertical, Partial<Record<ErpModule, boolean | "partial">>> = {
  Reseller:     { P2P: true,    O2C: true,     SupplyChain: true },
  Manufacturer: { P2I: true,    BOM: true,     P2P: true, O2C: true, SupplyChain: true },
  Farm:         { P2I: true,    BOM: "partial", P2P: true, O2C: true, SupplyChain: true },
  Eatery:       { P2I: "partial", BOM: "partial", P2P: true, O2C: true },
  Workshop:     { BOM: "partial", P2P: true,   O2C: true },
  RealEstate:   { P2P: true,    O2C: "partial" },
};

/** Every feature a "partial" module switches off, per vertical. One entry per partial cell in
 *  VERTICAL_MODULES; each is covered by exactly one test (erp-domain/tests/verticals.test.ts).
 *  shortcut: feature lists are the proposed scope, not yet enforced by a gate; confirm with product. */
export const PARTIAL_FEATURES = [
  { vertical: "Farm", module: "BOM", feature: "multi-level-assemblies", note: "Single-level recipes only (inputs to crop/livestock output)." },
  { vertical: "Eatery", module: "P2I", feature: "inventory-valuation", note: "Stock counts only; no costed valuation layers." },
  { vertical: "Eatery", module: "BOM", feature: "multi-level-assemblies", note: "Dish recipes only; no sub-assembly nesting." },
  { vertical: "Workshop", module: "BOM", feature: "production-routing", note: "Job parts lists only; no routing or work centres." },
  { vertical: "RealEstate", module: "O2C", feature: "stock-fulfilment", note: "Lease and rent orders only; no goods picking or shipping." },
] as const satisfies ReadonlyArray<{ vertical: Vertical; module: ErpModule; feature: string; note: string }>;
