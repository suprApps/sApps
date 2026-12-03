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
