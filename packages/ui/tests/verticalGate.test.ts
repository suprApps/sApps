// TASK-UI-010: canAccess(vertical, module, minAccess) and <VerticalGate minAccess>.
import { afterEach, describe, expect, it } from "vitest";
import { render } from "svelte/server";
import { createRawSnippet } from "svelte";
import { ERP_MODULES, VERTICALS } from "@sapps/shared-schemas";
import { moduleAccess } from "@sapps/erp-domain/verticals";
import { canAccess } from "../src/lib/utils/verticalGate.js";
import VerticalGate from "../src/lib/guards/VerticalGate.svelte";
import { currentVertical } from "../src/lib/stores/hub.js";

afterEach(() => currentVertical.set("Reseller"));

describe("canAccess", () => {
  it("the spec cases", () => {
    expect(canAccess("Reseller", "BOM", "any")).toBe(false);
    expect(canAccess("Manufacturer", "BOM", "full")).toBe(true);
    expect(canAccess("Farm", "BOM", "partial")).toBe(true);
  });

  it("a partial module passes 'any' and 'partial', not 'full'", () => {
    expect(canAccess("Farm", "BOM")).toBe(true);
    expect(canAccess("Farm", "BOM", "full")).toBe(false);
    expect(canAccess("RealEstate", "O2C", "partial")).toBe(true);
    expect(canAccess("RealEstate", "O2C", "full")).toBe(false);
  });

  it("every vertical and module, at every level, follows the rule pack", () => {
    for (const v of VERTICALS) {
      for (const m of ERP_MODULES) {
        const level = moduleAccess(v, m);
        expect(canAccess(v, m, "any")).toBe(level !== "none");
        expect(canAccess(v, m, "partial")).toBe(level !== "none");
        expect(canAccess(v, m, "full")).toBe(level === "full");
      }
    }
  });
});

describe("<VerticalGate minAccess>", () => {
  const body = createRawSnippet(() => ({ render: () => "<p>inside</p>" }));
  const html = (props: Record<string, unknown>) => render(VerticalGate, { props: { children: body, ...props } }).body;

  it("'full' hides a partial module; the default shows it", () => {
    currentVertical.set("Farm");
    expect(html({ module: "BOM" })).toContain("inside");
    expect(html({ module: "BOM", minAccess: "partial" })).toContain("inside");
    expect(html({ module: "BOM", minAccess: "full" })).toContain("not available for your kind of Hub");
    currentVertical.set("Manufacturer");
    expect(html({ module: "BOM", minAccess: "full" })).toContain("inside");
  });

  it("a vertical and a level together must both hold", () => {
    currentVertical.set("Farm");
    expect(html({ vertical: "Farm", module: "P2I", minAccess: "full" })).toContain("inside");
    expect(html({ vertical: "Farm", module: "BOM", minAccess: "full" })).not.toContain("inside");
  });
});
