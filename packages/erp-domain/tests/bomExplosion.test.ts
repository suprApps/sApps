// BOM rules: explosion, scrap/yield, cycles, units, costed roll-up
import { describe, it, expect } from "vitest";
import { explodeBom, costBom, validateBomStructure, type BomDefinition } from "../src/bom/explosion.js";

const line = (componentId: string, quantity: number, unit = "ea", scrapPct?: number) => ({
  componentId, quantity, unit, ...(scrapPct === undefined ? {} : { scrapPct }),
});
const def = (parentId: string, components: unknown[], over: Record<string, unknown> = {}) =>
  ({ parentId, unit: "ea", components, ...over }) as unknown as BomDefinition;

// bike(1) = 2 wheel + 1 frame; wheel = 36 spoke + 1 rim
const bike = () => [
  def("bike", [line("wheel", 2), line("frame", 1)]),
  def("wheel", [line("spoke", 36), line("rim", 1)]),
];

describe("explodeBom", () => {
  it("explodes two levels into totals", () => {
    const r = explodeBom({ rootId: "bike", quantity: 10, definitions: bike() });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const by = Object.fromEntries(r.explosion.requirements.map((x) => [x.componentId, x]));
    expect(by.wheel).toMatchObject({ requiredQuantity: 20, level: 2, kind: "assembly" });
    expect(by.spoke).toMatchObject({ requiredQuantity: 720, level: 3, kind: "raw" });
    expect(by.frame).toMatchObject({ requiredQuantity: 10, level: 2, kind: "raw" });
    expect(r.explosion.unit).toBe("ea");
  });

  it("adds a part used in two places and keeps its shallowest level", () => {
    const defs = [def("a", [line("b", 1), line("x", 1)]), def("b", [line("x", 2)])];
    const r = explodeBom({ rootId: "a", quantity: 1, definitions: defs });
    if (!r.ok) throw new Error("expected ok");
    const x = r.explosion.requirements.find((q) => q.componentId === "x")!;
    expect(x).toMatchObject({ requiredQuantity: 3, level: 2 });
  });

  it("grows the need with scrap and yield", () => {
    const defs = [def("cake", [line("flour", 1, "kg", 0.2)], { outputQuantity: 4, yieldPct: 0.5 })];
    const r = explodeBom({ rootId: "cake", quantity: 8, definitions: defs });
    if (!r.ok) throw new Error("expected ok");
    // 8 / (4*0.5) = 4 batches; 4 * 1 / 0.8 = 5 kg
    expect(r.explosion.requirements[0]!.requiredQuantity).toBe(5);
  });

  it("scrap compounds through levels", () => {
    const defs = [def("a", [line("b", 1, "ea", 0.5)]), def("b", [line("c", 1, "ea", 0.5)])];
    const r = explodeBom({ rootId: "a", quantity: 1, definitions: defs });
    if (!r.ok) throw new Error("expected ok");
    expect(r.explosion.requirements.find((q) => q.componentId === "c")!.requiredQuantity).toBe(4);
  });

  it("rejects a cycle with its path", () => {
    const defs = [def("a", [line("b", 1)]), def("b", [line("c", 1)]), def("c", [line("a", 1)])];
    const r = explodeBom({ rootId: "a", quantity: 1, definitions: defs });
    expect(r).toMatchObject({ ok: false, code: "cycle", errors: ["cycle: a -> b -> c -> a"] });
  });

  it("rejects a cycle that does not include the root", () => {
    const defs = [def("a", [line("b", 1)]), def("b", [line("c", 1)]), def("c", [line("b", 1)])];
    expect(explodeBom({ rootId: "a", quantity: 1, definitions: defs })).toMatchObject({ ok: false, code: "cycle" });
  });

  it("rejects a part that contains itself", () => {
    const r = explodeBom({ rootId: "a", quantity: 1, definitions: [def("a", [line("a", 1)])] });
    expect(r).toMatchObject({ ok: false, code: "invalid_input" });
  });

  it("allows a diamond (shared sub-assembly is not a cycle)", () => {
    const defs = [def("a", [line("b", 1), line("c", 1)]), def("b", [line("d", 1)]), def("c", [line("d", 1)]), def("d", [line("e", 1)])];
    const r = explodeBom({ rootId: "a", quantity: 1, definitions: defs });
    if (!r.ok) throw new Error("expected ok");
    expect(r.explosion.requirements.find((q) => q.componentId === "e")!.requiredQuantity).toBe(2);
  });

  it("rejects a unit that differs from the part's own definition", () => {
    const defs = [def("a", [line("b", 1, "kg")]), def("b", [line("c", 1)], { unit: "g" })];
    expect(explodeBom({ rootId: "a", quantity: 1, definitions: defs })).toMatchObject({ ok: false, code: "unit_mismatch" });
  });

  it("rejects one raw material in two units", () => {
    const defs = [def("a", [line("b", 1), line("c", 1)]), def("b", [line("x", 1, "kg")]), def("c", [line("x", 1, "g")])];
    const r = explodeBom({ rootId: "a", quantity: 1, definitions: defs });
    expect(r).toMatchObject({ ok: false, code: "unit_mismatch" });
  });

  it("rejects an unknown root", () => {
    expect(explodeBom({ rootId: "zzz", quantity: 1, definitions: bike() })).toMatchObject({ ok: false, code: "unknown_root" });
  });

  it("rejects trees deeper than the limit", () => {
    const defs = Array.from({ length: 11 }, (_, i) => def(`p${i}`, [line(`p${i + 1}`, 1)]));
    expect(explodeBom({ rootId: "p0", quantity: 1, definitions: defs })).toMatchObject({ ok: false, code: "too_deep" });
    expect(explodeBom({ rootId: "p2", quantity: 1, definitions: defs })).toMatchObject({ ok: true });
  });

  it.each([
    ["non-object", null],
    ["zero quantity", { rootId: "bike", quantity: 0, definitions: bike() }],
    ["NaN quantity", { rootId: "bike", quantity: NaN, definitions: bike() }],
    ["scrap of 100%", { rootId: "a", quantity: 1, definitions: [def("a", [line("b", 1, "ea", 1)])] }],
    ["negative scrap", { rootId: "a", quantity: 1, definitions: [def("a", [line("b", 1, "ea", -0.1)])] }],
    ["zero yield", { rootId: "a", quantity: 1, definitions: [def("a", [line("b", 1)], { yieldPct: 0 })] }],
    ["yield over 100%", { rootId: "a", quantity: 1, definitions: [def("a", [line("b", 1)], { yieldPct: 1.1 })] }],
    ["no components", { rootId: "a", quantity: 1, definitions: [def("a", [])] }],
    ["duplicate component", { rootId: "a", quantity: 1, definitions: [def("a", [line("b", 1), line("b", 2)])] }],
    ["duplicate parent", { rootId: "a", quantity: 1, definitions: [def("a", [line("b", 1)]), def("a", [line("c", 1)])] }],
    ["extra key", { rootId: "a", quantity: 1, definitions: bike(), extra: 1 }],
  ])("returns invalid_input for %s without throwing", (_n, input) => {
    expect(explodeBom(input)).toMatchObject({ ok: false, code: "invalid_input" });
  });
});

describe("validateBomStructure", () => {
  it("passes a good catalogue and fails a bad one", () => {
    expect(validateBomStructure({ rootId: "bike", quantity: 1, definitions: bike() })).toEqual({ ok: true });
    expect(validateBomStructure({ rootId: "nope", quantity: 1, definitions: bike() })).toMatchObject({ ok: false, code: "unknown_root" });
    expect(validateBomStructure(7)).toMatchObject({ ok: false, code: "invalid_input" });
  });
});

describe("costBom", () => {
  it("rolls raw material cost up to a total and unit cost", () => {
    const r = costBom({
      rootId: "bike", quantity: 10, definitions: bike(),
      unitCostsMinor: { spoke: 10, rim: 500, frame: 2000 },
    });
    if (!r.ok) throw new Error("expected ok");
    // 720*10 + 20*500 + 10*2000 = 37200
    expect(r.costing.totalCostMinor).toBe(37200);
    expect(r.costing.unitCostMinor).toBe(3720);
    expect(r.costing.unpricedComponents).toEqual([]);
    expect(r.costing.lines.map((l) => l.componentId).sort()).toEqual(["frame", "rim", "spoke"]);
  });

  it("includes scrap in cost and reports unpriced materials", () => {
    const defs = [def("a", [line("b", 1, "ea", 0.5), line("c", 1)])];
    const r = costBom({ rootId: "a", quantity: 1, definitions: defs, unitCostsMinor: { b: 100 } });
    if (!r.ok) throw new Error("expected ok");
    expect(r.costing.totalCostMinor).toBe(200);
    expect(r.costing.unpricedComponents).toEqual(["c"]);
    expect(r.costing.lines.find((l) => l.componentId === "c")!.unitCostMinor).toBeNull();
  });

  it("returns failures instead of throwing", () => {
    expect(costBom({ rootId: "bike", quantity: 1, definitions: bike() })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(costBom({ rootId: "bike", quantity: 1, definitions: bike(), unitCostsMinor: { spoke: -1 } })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(costBom({ rootId: "bike", quantity: 1, definitions: bike(), unitCostsMinor: { spoke: 1.5 } })).toMatchObject({ ok: false, code: "invalid_input" });
    const cyc = [def("a", [line("b", 1)]), def("b", [line("a", 1)])];
    expect(costBom({ rootId: "a", quantity: 1, definitions: cyc, unitCostsMinor: {} })).toMatchObject({ ok: false, code: "cycle" });
  });
});
