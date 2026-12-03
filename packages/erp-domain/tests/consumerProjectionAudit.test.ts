// TASK-ERP-060 — Consumer projection audit.
// Everything that leaves the Hub for a consumer or an agent goes through projection.ts.
// These tests feed it objects carrying private fields (costOfGoods, supplierMargin, seatRoster,
// billingHistory and the rest of the private list) and check that none of them come out,
// at any depth, in any spelling.
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { randomUUID } from "node:crypto";
import {
  applyConsumerProjection, projectOrder, projectInventoryItem, PRIVATE_ORDER_FIELDS,
} from "../src/shared/projection.js";
import { createSalesOrder } from "../src/order-to-cash/rules.js";
import { PublicHubMetadataSchema } from "@sapps/shared-schemas";

/** The four fields the audit names, plus the rest of the design's private list. */
const SPEC_FIELDS = ["costOfGoods", "supplierMargin", "seatRoster", "billingHistory"] as const;
const DESIGN_FIELDS = ["unitCost", "totalCost", "agentConfig", "keyRef"] as const;
const ALL_PRIVATE = [...SPEC_FIELDS, ...DESIGN_FIELDS];

const normalise = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
const PRIVATE_NORMALISED = new Set(ALL_PRIVATE.map(normalise));

/** Every key path in `value` whose name is private, at any depth. */
function leaks(value: unknown, path = "$", seen = new Set<object>()): string[] {
  if (value === null || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  const found: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    if (PRIVATE_NORMALISED.has(normalise(k))) found.push(`${path}.${k}`);
    found.push(...leaks(v, `${path}.${k}`, seen));
  }
  return found;
}

const privateExtras = () => ({
  costOfGoods: 1_250, supplierMargin: 0.31, seatRoster: [{ did: "did:key:z6MkStaff1", name: "Alice" }],
  billingHistory: [{ month: "2026-11", chargeZAR: 200 }],
  unitCost: 900, totalCost: 9_000, agentConfig: { endpoint: "https://llm.example", keyRef: "k1" }, keyRef: "k1",
});

describe("the four named fields never come out", () => {
  const inventoryRow = { id: "i1", hubId: "h1", sku: "FLOUR", description: "Flour", qtyOnHand: 40, unit: "kg", lotTracked: false, updatedAt: "2026-12-01T00:00:00.000Z" };
  const order = () => ({
    ...createSalesOrder({
      id: randomUUID(), hubId: "h1", customerRef: "c1", currency: "ZAR", now: new Date("2026-12-01T00:00:00.000Z"),
      lines: [{ id: randomUUID(), sku: "FLOUR", description: "Flour", quantity: 2, unitPriceMinor: 5_000 }],
    }),
  });

  for (const field of ALL_PRIVATE) {
    it(`projectOrder strips top-level ${field}`, () => {
      const out = projectOrder({ ...order(), [field]: "secret" });
      expect(leaks(out)).toEqual([]);
      expect(out).toHaveProperty("status"); // the public part is still there
    });
    it(`projectInventoryItem strips top-level ${field}`, () => {
      const out = projectInventoryItem({ ...inventoryRow, [field]: "secret" });
      expect(leaks(out)).toEqual([]);
      expect(out).toMatchObject({ sku: "FLOUR", qtyOnHand: 40 });
    });
  }

  it("projectOrder strips all private fields at once and leaves the rest", () => {
    const o = order();
    const out = projectOrder({ ...o, ...privateExtras() });
    expect(leaks(out)).toEqual([]);
    expect(out).toMatchObject({ id: o.id, status: "draft", customerRef: "c1", currency: "ZAR" });
  });

  it("strips private fields nested in objects and in arrays (e.g. on each order line)", () => {
    const o = order();
    const dirty = {
      ...o,
      lines: o.lines.map((l) => ({ ...l, ...privateExtras() })),
      meta: { audit: { deep: { costOfGoods: 5, ok: "keep" } } },
      history: [[{ supplierMargin: 1 }], { seatRoster: [] }],
    };
    const out = projectOrder(dirty) as Record<string, any>;
    expect(leaks(out)).toEqual([]);
    expect(out.lines[0]).toMatchObject({ sku: "FLOUR", quantity: 2 }); // public line data survives
    expect(out.meta.audit.deep).toEqual({ ok: "keep" });
  });

  it("strips private names however they are spelled", () => {
    const spellings = [
      "cost_of_goods", "CostOfGoods", "COSTOFGOODS", "cost-of-goods", "Cost Of Goods", "costofgoods",
      "supplier_margin", "SupplierMargin", "seat_roster", "SEATROSTER", "billing_history", "Billing-History",
      "unit_cost", "total_cost", "agent_config", "key_ref", "KeyRef",
    ];
    for (const s of spellings) {
      expect(leaks(projectOrder({ id: "x", [s]: 1 })), s).toEqual([]);
      expect(leaks(projectInventoryItem({ sku: "x", [s]: 1 })), s).toEqual([]);
    }
  });

  it("applyConsumerProjection applies a caller's own list at any depth too", () => {
    const out = applyConsumerProjection({ a: 1, secret: 2, n: { secret: 3, b: [{ secret: 4, c: 5 }] } }, ["secret"]);
    expect(out).toEqual({ a: 1, n: { b: [{ c: 5 }] } });
  });
});

describe("inventory projection is an allowlist", () => {
  it("returns only the declared public fields, so a field added later cannot leak by default", () => {
    const row = { id: "i1", hubId: "h1", sku: "A", description: "d", qtyOnHand: 3, unit: "ea", updatedAt: "t",
      internalNote: "supplier is desperate", shelfCostCentre: "CC-9", lotTracked: true, supplierName: "Acme" };
    expect(projectInventoryItem(row)).toEqual({ id: "i1", sku: "A", description: "d", qtyOnHand: 3, unit: "ea", updatedAt: "t" });
  });
});

describe("safe handling of awkward input", () => {
  it("does not change its input", () => {
    const input = { id: 1, costOfGoods: 5, nested: { seatRoster: [1], keep: true } };
    const snapshot = JSON.stringify(input);
    projectOrder(input);
    projectInventoryItem(input);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it("an object key '__proto__' from parsed JSON cannot pollute anything, and does not carry private data through", () => {
    const hostile = JSON.parse('{"id":1,"__proto__":{"costOfGoods":5,"polluted":true},"nested":{"__proto__":{"seatRoster":[]}}}');
    const out = projectOrder(hostile) as Record<string, any>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).costOfGoods).toBeUndefined();
    expect(Object.keys(out)).not.toContain("__proto__");
    expect(JSON.stringify(out)).not.toMatch(/costOfGoods|seatRoster|polluted/);
    expect(out.id).toBe(1);
  });

  it("copes with a cycle without looping, and without emitting private fields", () => {
    const a: Record<string, unknown> = { id: 1, costOfGoods: 5 };
    a.self = a;
    a.child = { parent: a, seatRoster: [] };
    const out = projectOrder(a);
    expect(leaks(out)).toEqual([]);
    expect(() => JSON.stringify(out)).not.toThrow(); // the output has no cycle either
  });

  it("refuses absurdly deep input instead of overflowing the stack", () => {
    let deep: Record<string, unknown> = { v: 1 };
    for (let i = 0; i < 100_000; i++) deep = { n: deep };
    expect(() => projectOrder(deep)).toThrow(RangeError);
  });

  it("keeps dates, null and primitives intact", () => {
    const d = new Date("2026-12-01T00:00:00.000Z");
    const out = projectOrder({ id: 1, at: d, none: null, flag: false, zero: 0, text: "" }) as Record<string, unknown>;
    expect(out).toEqual({ id: 1, at: d, none: null, flag: false, zero: 0, text: "" });
  });

  it("projects class instances as plain data, not as live objects with methods or hidden fields", () => {
    class Row { id = 1; costOfGoods = 9; #hidden = "x"; get secret() { return this.#hidden; } }
    const out = projectOrder({ row: new Row() }) as Record<string, any>;
    expect(out.row).toEqual({ id: 1 });
    expect(Object.getPrototypeOf(out.row)).toBe(Object.prototype);
  });
});

describe("fuzz: 1000 random objects with private fields mixed in at random depths", () => {
  const PRIVATE_SPELLINGS = [...ALL_PRIVATE, "cost_of_goods", "COSTOFGOODS", "Supplier-Margin", "seat_roster", "BillingHistory", "key_ref"];
  const publicKey = fc.constantFrom("id", "name", "status", "sku", "qty", "items", "lines", "meta", "note", "x", "y");
  const privateKey = fc.constantFrom(...PRIVATE_SPELLINGS);

  const tree = fc.letrec((self) => ({
    leaf: fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null)),
    node: fc.oneof(
      { depthSize: "small" },
      self("leaf"),
      fc.array(self("node"), { maxLength: 4 }),
      fc.dictionary(fc.oneof(publicKey, privateKey), self("node"), { maxKeys: 5 })
    ),
  })).node;

  /** Independent oracle: what a correct projection must contain. */
  const expected = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(expected);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v).filter(([k]) => !PRIVATE_NORMALISED.has(normalise(k))).map(([k, x]) => [k, expected(x)])
      );
    }
    return v;
  };

  const record = fc.dictionary(fc.oneof(publicKey, privateKey), tree, { maxKeys: 6 });

  it("projectOrder: no private field survives, and nothing public is lost", () => {
    fc.assert(
      fc.property(record, (input) => {
        const out = projectOrder(input as Record<string, unknown>);
        return leaks(out).length === 0 && JSON.stringify(out) === JSON.stringify(expected(input));
      }),
      { numRuns: 1000 }
    );
  });

  it("projectInventoryItem: no private field survives", () => {
    fc.assert(
      fc.property(record, (input) => leaks(projectInventoryItem(input as Record<string, unknown>)).length === 0),
      { numRuns: 1000 }
    );
  });

  it("applyConsumerProjection with the shared list: no private field survives", () => {
    fc.assert(
      fc.property(record, (input) => leaks(applyConsumerProjection(input as Record<string, unknown>, PRIVATE_ORDER_FIELDS)).length === 0),
      { numRuns: 1000 }
    );
  });
});

describe("public Hub metadata (what discovery shows any peer)", () => {
  it("drops private fields that were mixed into the record", () => {
    const parsed = PublicHubMetadataSchema.parse({
      hubId: randomUUID(), did: "did:key:z6MkHub", vertical: "Farm", name: "Green Acres",
      publicEndpoints: ["https://hub.example/"], capabilities: ["O2C"], status: "active",
      ...privateExtras(),
    });
    expect(leaks(parsed)).toEqual([]);
    expect(Object.keys(parsed).sort()).toEqual(["capabilities", "did", "hubId", "name", "publicEndpoints", "status", "vertical"]);
  });
});
