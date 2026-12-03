// TASK-ERP-021 — BOM cost roll-up
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { randomUUID } from "node:crypto";
import { rollUpCost, InvalidPrice } from "../src/bom/costing.js";
import { BOMDocumentSchema, type BOMDocument, type BOMNode } from "../src/bom/schemas.js";

const node = (componentId: string, quantity: number, over: Partial<BOMNode> = {}): BOMNode => ({
  nodeId: randomUUID(), componentId, quantity, unit: "ea", children: [], ...over,
});

const bom = (root: BOMNode, variant: BOMDocument["variant"] = "Standard"): BOMDocument =>
  BOMDocumentSchema.parse({
    bomId: randomUUID(), hubId: "h1", name: "B", variant, version: 1,
    createdAt: "2026-12-03T10:00:00.000Z", root,
  }) as BOMDocument;

const prices = (o: Record<string, number>) => new Map(Object.entries(o));

// loaf(1) -> flour(0.5), dough(2) -> [yeast(0.01), sugar(0.5)], salt(0.01)
const loaf = () =>
  node("loaf", 1, {
    children: [
      node("flour", 0.5),
      node("dough", 2, { children: [node("yeast", 0.01), node("sugar", 0.5)] }),
      node("salt", 0.01),
    ],
  });
const loafPrices = prices({ flour: 20, yeast: 100, sugar: 10, salt: 30 });

describe("rollUpCost", () => {
  it("3-level BOM matches the manual calculation", () => {
    // flour 0.5*20=10; dough 2*(0.01*100 + 0.5*10)=2*6=12; salt 0.01*30=0.3; total 22.3
    const r = rollUpCost(bom(loaf()), loafPrices);
    expect(r.totalCost).toBeCloseTo(22.3);
    const byComponent = Object.fromEntries(r.nodes.map((n) => [n.componentId, n]));
    expect(byComponent.flour!.cost).toBeCloseTo(10);
    expect(byComponent.dough!.cost).toBeCloseTo(12);
    expect(byComponent.salt!.cost).toBeCloseTo(0.3);
    expect(byComponent.loaf!.cost).toBeCloseTo(22.3);
    expect(r.unpricedComponents).toEqual([]);
  });

  it("lists nodes in pre-order with depths", () => {
    const r = rollUpCost(bom(loaf()), loafPrices);
    expect(r.nodes.map((n) => [n.componentId, n.depth])).toEqual([
      ["loaf", 1], ["flour", 2], ["dough", 2], ["yeast", 3], ["sugar", 3], ["salt", 2],
    ]);
  });

  it("multiplies quantities down the tree (root quantity scales the total)", () => {
    const three = node("loaf", 3, { children: loaf().children });
    expect(rollUpCost(bom(three), loafPrices).totalCost).toBeCloseTo(22.3 * 3);
  });

  it("a lone leaf root is priced directly", () => {
    expect(rollUpCost(bom(node("flour", 4)), prices({ flour: 5 })).totalCost).toBe(20);
  });

  describe("substitution", () => {
    const withSubs = () =>
      node("loaf", 1, {
        children: [
          node("butter", 2, {
            substitutes: [
              { substituteComponentId: "margarine", priority: 1 },
              { substituteComponentId: "oil", priority: 0 },
            ],
          }),
        ],
      });

    it("uses a substitute when the primary has no price, and flags it", () => {
      const r = rollUpCost(bom(withSubs()), prices({ margarine: 8, oil: 6 }));
      const n = r.nodes.find((x) => x.componentId === "butter")!;
      expect(n.substituted).toBe(true);
      expect(n.pricedAs).toBe("oil"); // priority 0 beats priority 1, regardless of array order
      expect(n.cost).toBe(12);
    });

    it("skips substitutes that have no price and falls through to the next", () => {
      const r = rollUpCost(bom(withSubs()), prices({ margarine: 8 }));
      const n = r.nodes.find((x) => x.componentId === "butter")!;
      expect(n.pricedAs).toBe("margarine");
      expect(n.cost).toBe(16);
    });

    it("keeps the primary when it has a price, even if a substitute is cheaper", () => {
      const r = rollUpCost(bom(withSubs()), prices({ butter: 50, oil: 1 }));
      const n = r.nodes.find((x) => x.componentId === "butter")!;
      expect(n.substituted).toBe(false);
      expect(n.pricedAs).toBe("butter");
      expect(n.cost).toBe(100);
    });

    it("treats a price of 0 as a real price, not as missing", () => {
      const r = rollUpCost(bom(withSubs()), prices({ butter: 0, oil: 6 }));
      expect(r.nodes.find((x) => x.componentId === "butter")!.substituted).toBe(false);
      expect(r.totalCost).toBe(0);
    });
  });

  describe("missing prices", () => {
    it("costs an unpriced leaf at 0 and reports it once", () => {
      const root = node("loaf", 1, { children: [node("ghost", 1), node("ghost", 2), node("flour", 1)] });
      const r = rollUpCost(bom(root), prices({ flour: 4 }));
      expect(r.totalCost).toBe(4);
      expect(r.unpricedComponents).toEqual(["ghost"]);
      expect(r.nodes.filter((n) => n.unpriced)).toHaveLength(2);
    });

    it("falls back to the node's own unitCost after the map and substitutes", () => {
      const root = node("loaf", 1, {
        children: [
          node("a", 2, { unitCost: 7 }),
          node("b", 1, { unitCost: 7, substitutes: [{ substituteComponentId: "b2", priority: 0 }] }),
        ],
      });
      const r = rollUpCost(bom(root), prices({ b2: 3 }));
      expect(r.nodes.find((n) => n.componentId === "a")!.cost).toBe(14);
      expect(r.nodes.find((n) => n.componentId === "b")!.cost).toBe(3);
      expect(r.unpricedComponents).toEqual([]);
    });

    it("an assembly's own price is ignored", () => {
      const r = rollUpCost(bom(loaf()), prices({ ...Object.fromEntries(loafPrices), dough: 999 }));
      expect(r.totalCost).toBeCloseTo(22.3);
    });
  });

  describe("variants", () => {
    it("Recipe: portionCost = totalCost / portionCount", () => {
      const root = node("cake", 1, { portionCount: 8, children: [node("flour", 2), node("sugar", 1)] });
      const r = rollUpCost(bom(root, "Recipe"), prices({ flour: 10, sugar: 20 }));
      expect(r.totalCost).toBe(40);
      expect(r.portionCost).toBe(5);
      expect("labourMinutes" in r).toBe(false);
    });

    it("JobCard: labourMinutes sums node minutes scaled by quantity down the tree", () => {
      const root = node("service", 1, {
        labourMinutes: 10,
        children: [
          node("strip", 2, { labourMinutes: 15, children: [node("bolt", 3, { labourMinutes: 1 })] }),
          node("paint", 1, { labourMinutes: 20 }),
        ],
      });
      const r = rollUpCost(bom(root, "JobCard"), prices({ bolt: 2, paint: 30 }));
      // 10*1 + 15*2 + 1*(2*3) + 20*1 = 66
      expect(r.labourMinutes).toBe(66);
      expect(r.totalCost).toBe(1 * (2 * (3 * 2) + 30));
      expect("portionCost" in r).toBe(false);
    });

    it("JobCard with no labour minutes reports 0", () => {
      expect(rollUpCost(bom(node("x", 1), "JobCard"), prices({ x: 1 })).labourMinutes).toBe(0);
    });

    it("Standard has neither derived field", () => {
      const r = rollUpCost(bom(node("x", 1)), prices({ x: 1 }));
      expect("portionCost" in r).toBe(false);
      expect("labourMinutes" in r).toBe(false);
    });
  });

  describe("input checks and purity", () => {
    it("rejects negative, NaN and infinite prices", () => {
      for (const bad of [-1, Number.NaN, Infinity]) {
        expect(() => rollUpCost(bom(node("x", 1)), prices({ x: bad }))).toThrow(InvalidPrice);
      }
    });

    it("does not mutate its inputs and is deterministic", () => {
      const doc = bom(loaf());
      const snapshot = JSON.stringify(doc);
      const map = loafPrices;
      const a = rollUpCost(doc, map);
      const b = rollUpCost(doc, map);
      expect(a).toEqual(b);
      expect(JSON.stringify(doc)).toBe(snapshot);
      expect(map.size).toBe(4);
    });

    it("property: doubling every price doubles the total", () => {
      fc.assert(
        fc.property(
          fc.array(fc.double({ min: 0, max: 1000, noNaN: true }), { minLength: 4, maxLength: 4 }),
          (ps) => {
            const m1 = prices({ flour: ps[0]!, yeast: ps[1]!, sugar: ps[2]!, salt: ps[3]! });
            const m2 = prices({ flour: ps[0]! * 2, yeast: ps[1]! * 2, sugar: ps[2]! * 2, salt: ps[3]! * 2 });
            const d = bom(loaf());
            const t1 = rollUpCost(d, m1).totalCost;
            return Math.abs(rollUpCost(d, m2).totalCost - 2 * t1) <= 1e-6 * Math.max(1, t1);
          }
        ),
        { numRuns: 200 }
      );
    });
  });
});
