// TASK-ERP-020 — BOM schemas, tables, store
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { bomNodes, bomDocuments, substitutionRules } from "../src/db/schema.js";
import {
  BOMDocumentSchema,
  BOMNodeSchema,
  SubstitutionRuleSchema,
  bomDepth,
  MAX_BOM_DEPTH,
  type BOMNode,
} from "../src/bom/schemas.js";
import { saveBom, loadBom, BomNotFound } from "../src/bom/store.js";

const node = (over: Partial<BOMNode> = {}): BOMNode => ({
  nodeId: randomUUID(), componentId: "c", quantity: 1, unit: "ea", children: [], ...over,
});

/** A chain of `levels` nodes (root = level 1). */
function chain(levels: number): BOMNode {
  let n = node({ componentId: `level-${levels}` });
  for (let i = levels - 1; i >= 1; i--) n = node({ componentId: `level-${i}`, children: [n] });
  return n;
}

const doc = (over: Record<string, unknown> = {}) => ({
  bomId: randomUUID(), hubId: "h1", name: "Bread", variant: "Standard", version: 1,
  createdAt: "2026-12-03T10:00:00.000Z", root: node(), ...over,
});

describe("depth rule", () => {
  it("depth 10 passes, depth 11 fails (node schema)", () => {
    expect(BOMNodeSchema.safeParse(chain(10)).success).toBe(true);
    const r = BOMNodeSchema.safeParse(chain(11));
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).toMatch(/deeper than 10/);
  });

  it("depth 10 passes, depth 11 fails (document schema)", () => {
    expect(BOMDocumentSchema.safeParse(doc({ root: chain(10) })).success).toBe(true);
    expect(BOMDocumentSchema.safeParse(doc({ root: chain(11) })).success).toBe(false);
  });

  it("measures the deepest branch, not the widest level", () => {
    const wide = node({ children: Array.from({ length: 50 }, () => node()) });
    expect(bomDepth(wide)).toBe(2);
    expect(BOMNodeSchema.safeParse(wide).success).toBe(true);
    const lopsided = node({ children: [node(), chain(10)] });
    expect(bomDepth(lopsided)).toBe(11);
    expect(BOMNodeSchema.safeParse(lopsided).success).toBe(false);
  });

  it("rejects a hostile 100,000-level tree without overflowing the stack", () => {
    let deep: unknown = { nodeId: "x", children: [] };
    for (let i = 0; i < 100_000; i++) deep = { nodeId: "x", children: [deep] };
    expect(() => BOMNodeSchema.safeParse(deep)).not.toThrow();
    expect(BOMNodeSchema.safeParse(deep).success).toBe(false);
  });

  it("rejects a cyclic structure", () => {
    const a: Record<string, unknown> = { children: [] };
    (a.children as unknown[]).push(a);
    expect(bomDepth(a)).toBe(Infinity);
    expect(BOMNodeSchema.safeParse(a).success).toBe(false);
  });

  it("fuzz: any chain up to 10 passes and 11..30 fails", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 30 }), (levels) =>
        BOMNodeSchema.safeParse(chain(levels)).success === (levels <= MAX_BOM_DEPTH)
      ),
      { numRuns: 200 }
    );
  });
});

describe("node and rule validation", () => {
  it("rejects bad quantities, ids and costs", () => {
    expect(BOMNodeSchema.safeParse(node({ quantity: 0 })).success).toBe(false);
    expect(BOMNodeSchema.safeParse(node({ quantity: Infinity })).success).toBe(false);
    expect(BOMNodeSchema.safeParse(node({ nodeId: "nope" })).success).toBe(false);
    expect(BOMNodeSchema.safeParse(node({ unitCost: -1 })).success).toBe(false);
    expect(BOMNodeSchema.safeParse(node({ componentId: "" })).success).toBe(false);
  });

  it("accepts a valid substitution rule and rejects bad ones", () => {
    expect(SubstitutionRuleSchema.parse({ substituteComponentId: "b", priority: 0, condition: "out_of_stock" })).toBeTruthy();
    expect(SubstitutionRuleSchema.safeParse({ substituteComponentId: "b", priority: -1 }).success).toBe(false);
    expect(SubstitutionRuleSchema.safeParse({ substituteComponentId: "b", priority: 1.5 }).success).toBe(false);
  });

  it("rejects duplicate priorities and self-substitution on a node", () => {
    const dup = node({ substitutes: [
      { substituteComponentId: "a", priority: 0 }, { substituteComponentId: "b", priority: 0 },
    ] });
    expect(BOMNodeSchema.safeParse(dup).success).toBe(false);
    const self = node({ componentId: "c", substitutes: [{ substituteComponentId: "c", priority: 0 }] });
    expect(BOMNodeSchema.safeParse(self).success).toBe(false);
  });

  it("validates substitutes deep in the tree", () => {
    const bad = node({ children: [node({ children: [node({ substitutes: [
      { substituteComponentId: "a", priority: 0 }, { substituteComponentId: "b", priority: 0 },
    ] })] })] });
    expect(BOMNodeSchema.safeParse(bad).success).toBe(false);
  });
});

describe("variants", () => {
  it("Standard parses; unknown variant fails", () => {
    expect(BOMDocumentSchema.safeParse(doc()).success).toBe(true);
    expect(BOMDocumentSchema.safeParse(doc({ variant: "Weird" })).success).toBe(false);
  });

  it("Recipe needs portionCount on the root", () => {
    expect(BOMDocumentSchema.safeParse(doc({ variant: "Recipe" })).success).toBe(false);
    expect(BOMDocumentSchema.safeParse(doc({ variant: "Recipe", root: node({ portionCount: 8 }) })).success).toBe(true);
  });

  it("portionCount is rejected outside Recipe, labourMinutes outside JobCard", () => {
    expect(BOMDocumentSchema.safeParse(doc({ root: node({ portionCount: 8 }) })).success).toBe(false);
    expect(BOMDocumentSchema.safeParse(doc({ root: node({ labourMinutes: 30 }) })).success).toBe(false);
    expect(BOMDocumentSchema.safeParse(doc({ variant: "JobCard", root: node({ labourMinutes: 30 }) })).success).toBe(true);
  });

  it("rejects a non-object document", () => {
    for (const bad of [null, 5, "x", [], {}]) expect(BOMDocumentSchema.safeParse(bad).success).toBe(false);
  });
});

describe("tables and store", () => {
  const fresh = () => {
    const db = createErpDb(":memory:");
    runMigrations(db);
    return db;
  };

  const tree = () =>
    node({
      componentId: "loaf", quantity: 1, unit: "ea", unitCost: 0,
      children: [
        node({ componentId: "flour", quantity: 0.5, unit: "kg", unitCost: 20,
          substitutes: [
            { substituteComponentId: "rye", priority: 1 },
            { substituteComponentId: "spelt", priority: 0, condition: "out_of_stock" },
          ] }),
        node({ componentId: "dough", quantity: 1, unit: "ea", children: [node({ componentId: "yeast", quantity: 0.01, unit: "kg" })] }),
        node({ componentId: "salt", quantity: 0.01, unit: "kg" }),
      ],
    });

  it("round-trips a tree: structure, sibling order and substitutes", () => {
    const db = fresh();
    const saved = saveBom(db, doc({ root: tree() }));
    const loaded = loadBom(db, saved.bomId);
    expect(loaded.root.children.map((c) => c.componentId)).toEqual(["flour", "dough", "salt"]);
    expect(loaded.root.children[1]!.children[0]!.componentId).toBe("yeast");
    const flour = loaded.root.children[0]!;
    expect(flour.substitutes!.map((s) => s.substituteComponentId)).toEqual(["spelt", "rye"]); // by priority
    expect(flour.substitutes![0]!.condition).toBe("out_of_stock");
    expect(flour.substitutes![1]!.condition).toBeUndefined();
    expect(loaded.root.unitCost).toBe(0);
    expect(loaded.root.children[2]!.unitCost).toBeUndefined();
    expect(loaded).toEqual(BOMDocumentSchema.parse({ ...saved, root: loaded.root }));
  });

  it("stores depth per node and a single root", () => {
    const db = fresh();
    saveBom(db, doc({ root: chain(4) }));
    const rows = db.select().from(bomNodes).all();
    expect(rows.map((r) => r.depth).sort()).toEqual([1, 2, 3, 4]);
    expect(rows.filter((r) => r.parentNodeId === null)).toHaveLength(1);
  });

  it("round-trips a depth-10 tree", () => {
    const db = fresh();
    const saved = saveBom(db, doc({ root: chain(10) }));
    expect(bomDepth(loadBom(db, saved.bomId).root)).toBe(10);
  });

  it("round-trips Recipe and JobCard variants", () => {
    const db = fresh();
    const r = saveBom(db, doc({ name: "Cake", variant: "Recipe", root: node({ portionCount: 12 }) }));
    expect(loadBom(db, r.bomId).root.portionCount).toBe(12);
    const j = saveBom(db, doc({ name: "Service", variant: "JobCard", root: node({ labourMinutes: 45 }) }));
    expect(loadBom(db, j.bomId).root.labourMinutes).toBe(45);
  });

  it("refuses an invalid document and writes nothing", () => {
    const db = fresh();
    expect(() => saveBom(db, doc({ root: chain(11) }))).toThrow();
    expect(db.select().from(bomDocuments).all()).toHaveLength(0);
    expect(db.select().from(bomNodes).all()).toHaveLength(0);
  });

  it("versions are immutable: a duplicate (hub, name, version) fails and leaves the first intact", () => {
    const db = fresh();
    saveBom(db, doc({ root: tree() }));
    expect(() => saveBom(db, doc({ root: node() }))).toThrow();
    expect(db.select().from(bomDocuments).all()).toHaveLength(1);
    expect(db.select().from(bomNodes).all()).toHaveLength(5);
    saveBom(db, doc({ version: 2 })); // a new version is fine
  });

  it("throws BomNotFound for an unknown id", () => {
    expect(() => loadBom(fresh(), randomUUID())).toThrow(BomNotFound);
  });

  it("database rejects a second root and a depth of 11", () => {
    const db = fresh();
    const saved = saveBom(db, doc());
    const base = { bomId: saved.bomId, position: 0, componentId: "x", quantity: 1, unit: "ea" };
    expect(() => db.insert(bomNodes).values({ ...base, nodeId: randomUUID(), parentNodeId: null, depth: 1 }).run()).toThrow();
    expect(() => db.insert(bomNodes).values({ ...base, nodeId: randomUUID(), parentNodeId: saved.root.nodeId, depth: 11 }).run()).toThrow();
  });

  it("database enforces foreign keys and rule priority uniqueness", () => {
    const db = fresh();
    const saved = saveBom(db, doc());
    expect(() =>
      db.insert(bomNodes).values({
        nodeId: randomUUID(), bomId: saved.bomId, parentNodeId: "missing", position: 0, depth: 2,
        componentId: "x", quantity: 1, unit: "ea",
      }).run()
    ).toThrow();
    const rule = { nodeId: saved.root.nodeId, substituteComponentId: "s", priority: 0 };
    db.insert(substitutionRules).values({ ...rule, id: randomUUID() }).run();
    expect(() => db.insert(substitutionRules).values({ ...rule, id: randomUUID() }).run()).toThrow();
  });
});
