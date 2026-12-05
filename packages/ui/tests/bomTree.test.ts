// TASK-UI-021: BOMTree variant labels and figures, rendered with svelte/server.
import { describe, expect, it } from "vitest";
import { render } from "svelte/server";
import BOMTree from "../src/lib/components/erp/BOMTree.svelte";
import { BomViewSchema, type BomView } from "../src/lib/services/domainApi.js";
import { rand } from "../src/lib/bomLabels.js";

const leaf = (componentId: string, cost: number, extra: Partial<BomView["tree"]> = {}) => ({ nodeId: componentId, componentId, quantity: 1, unit: "ea", cost, unpriced: false, substituted: false, children: [], ...extra });
const view = (variant: BomView["variant"], extra: Partial<BomView> = {}): BomView => ({
  bomId: "b1", name: "Thing", variant, version: 1, createdAt: "2026-11-01T00:00:00.000Z", totalCost: 120, portionCost: null, labourMinutes: null, unpricedComponents: [],
  tree: { ...leaf("ROOT", 120), children: [leaf("A", 50), leaf("B", 70)] }, ...extra,
});
const html = (bom: BomView) => render(BOMTree, { props: { bom } }).body;

describe("BOMTree", () => {
  it("Standard: 'Bill of Materials' and the total cost", () => {
    const out = html(view("Standard"));
    expect(out).toContain("Bill of Materials");
    expect(out).toContain('data-testid="total-cost"');
    expect(out).toContain(rand(120));
  });

  it("Recipe: 'Recipe' and the portion cost, never the raw total", () => {
    const out = html(view("Recipe", { portionCost: 30 }));
    expect(out).toContain(">Recipe<");
    expect(out).toContain('data-testid="portion-cost"');
    expect(out).toContain(rand(30));
    expect(out).not.toContain(rand(120));
    expect(out).not.toContain('data-testid="total-cost"');
  });

  it("Job Card: 'Job Card' and labour minutes", () => {
    const out = html(view("JobCard", { labourMinutes: 45 }));
    expect(out).toContain("Job Card");
    expect(out).toContain('data-testid="labour-minutes"');
    expect(out).toContain("45 min");
    expect(out).not.toContain(rand(120));
  });

  it("assemblies are <details>, open at the root; unpriced parts are flagged in words", () => {
    const out = html(view("Standard", { unpricedComponents: ["B"], tree: { ...leaf("ROOT", 50), children: [leaf("A", 50), leaf("B", 0, { unpriced: true })] } }));
    expect(out).toMatch(/<details[^>]*open/);
    expect(out).toContain("No price yet for B");
    expect(out).toContain("No price");
  });

  it("the reply schema refuses a tree deeper than 10 levels", () => {
    let tree = leaf("L11", 1);
    for (let i = 10; i >= 1; i--) tree = { ...leaf(`L${i}`, 1), children: [tree] };
    expect(BomViewSchema.safeParse(view("Standard", { tree })).success).toBe(false);
    expect(BomViewSchema.safeParse(view("Standard")).success).toBe(true);
  });
});

describe("rand", () => {
  it("formats the same in every engine", () => {
    expect(rand(120)).toBe("R 120.00");
    expect(rand(1234.5)).toBe("R 1 234.50");
    expect(rand(1234567.891)).toBe("R 1 234 567.89");
    expect(rand(0)).toBe("R 0.00");
    expect(rand(-5)).toBe("-R 5.00");
  });
});
