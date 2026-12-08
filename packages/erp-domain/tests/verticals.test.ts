// TASK-UI-010 / ERP rule packs: the access level of every module for every vertical, as in the
// steering rule pack matrix ("partial" = the module is on, some features off).
import { describe, expect, it } from "vitest";
import { ERP_MODULES, PARTIAL_FEATURES, VERTICALS } from "@sapps/shared-schemas";
import { enabledModules, isModuleEnabled, moduleAccess, type ModuleAccess } from "../src/verticals/index.js";

const MATRIX: Record<(typeof VERTICALS)[number], Record<(typeof ERP_MODULES)[number], ModuleAccess>> = {
  Reseller: { P2I: "none", BOM: "none", P2P: "full", O2C: "full", SupplyChain: "full" },
  Manufacturer: { P2I: "full", BOM: "full", P2P: "full", O2C: "full", SupplyChain: "full" },
  Farm: { P2I: "full", BOM: "partial", P2P: "full", O2C: "full", SupplyChain: "full" },
  Eatery: { P2I: "partial", BOM: "partial", P2P: "full", O2C: "full", SupplyChain: "none" },
  Workshop: { P2I: "none", BOM: "partial", P2P: "full", O2C: "full", SupplyChain: "none" },
  RealEstate: { P2I: "none", BOM: "none", P2P: "full", O2C: "partial", SupplyChain: "none" },
};

describe("moduleAccess", () => {
  for (const vertical of VERTICALS) {
    it(`${vertical}: every module has the level from the rule pack matrix`, () => {
      for (const module of ERP_MODULES) expect(moduleAccess(vertical, module)).toBe(MATRIX[vertical][module]);
    });
  }

  it("isModuleEnabled and enabledModules agree with it", () => {
    for (const vertical of VERTICALS) {
      for (const module of ERP_MODULES) expect(isModuleEnabled(vertical, module)).toBe(MATRIX[vertical][module] !== "none");
      expect(enabledModules(vertical).sort()).toEqual(ERP_MODULES.filter((m) => MATRIX[vertical][m] !== "none").sort());
    }
  });
});

describe("partial features", () => {
  it("every partial cell in the matrix has at least one listed feature, and the reverse", () => {
    for (const vertical of VERTICALS) {
      for (const module of ERP_MODULES) {
        const listed = PARTIAL_FEATURES.some((f) => f.vertical === vertical && f.module === module);
        expect(listed).toBe(MATRIX[vertical][module] === "partial");
      }
    }
  });

  // One test per listed feature: the module is partial for that vertical (so the feature is off).
  for (const f of PARTIAL_FEATURES) {
    it(`partial feature ${f.vertical}.${f.module}.${f.feature} is off while the module stays on`, () => {
      expect(moduleAccess(f.vertical, f.module)).toBe("partial");
      expect(isModuleEnabled(f.vertical, f.module)).toBe(true);
    });
  }
});
