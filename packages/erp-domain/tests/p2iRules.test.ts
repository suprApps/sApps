// TASK-ERP-011 — P2I pure rule functions
import { describe, it, expect } from "vitest";
import {
  createProductionPlan,
  assignLot,
  executePlan,
  PlanNotExecutable,
  InsufficientInventory,
  LotRequired,
  LotMismatch,
} from "../src/plan-to-inventory/rules.js";
import type { ProductionPlan } from "../src/plan-to-inventory/schemas.js";

const PLAN_ID = "11111111-1111-4111-8111-111111111111";
const BOM_ID = "22222222-2222-4222-8222-222222222222";
const LOT_ID = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2026-12-03T10:00:00.000Z");

function counter() {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
}

const planParams = {
  planId: PLAN_ID, hubId: "h1", bomId: BOM_ID, targetQty: 10, unit: "kg",
  scheduledAt: "2026-12-04T08:00:00.000Z",
};
const activePlan: ProductionPlan = { ...createProductionPlan(planParams), status: "active" };

const opts = (extra = {}) => ({
  outputInventoryId: "bread",
  actorDid: "did:key:z6MkActor",
  now: NOW,
  newId: counter(),
  ...extra,
});

describe("createProductionPlan", () => {
  it("returns a draft plan", () => {
    expect(createProductionPlan(planParams)).toEqual({ ...planParams, status: "draft" });
  });
  it("rejects bad input", () => {
    expect(() => createProductionPlan({ ...planParams, targetQty: 0 })).toThrow();
    expect(() => createProductionPlan({ ...planParams, planId: "nope" })).toThrow();
  });
  it("is deterministic", () => {
    expect(createProductionPlan(planParams)).toEqual(createProductionPlan(planParams));
  });
});

describe("assignLot", () => {
  const batch = {
    lotId: LOT_ID, hubId: "h1", inventoryId: "bread", quantity: 10, unit: "kg",
    producedAt: "2026-12-03T00:00:00.000Z",
  };
  it("builds a lot without expiry", () => {
    expect(assignLot(batch)).toEqual(batch);
  });
  it("derives expiresAt from shelfLifeDays", () => {
    const lot = assignLot({ ...batch, shelfLifeDays: 3 });
    expect(lot.expiresAt).toBe("2026-12-06T00:00:00.000Z");
    expect("shelfLifeDays" in lot).toBe(false);
  });
  it("explicit expiresAt wins over shelfLifeDays", () => {
    const lot = assignLot({ ...batch, shelfLifeDays: 3, expiresAt: "2026-12-10T00:00:00.000Z" });
    expect(lot.expiresAt).toBe("2026-12-10T00:00:00.000Z");
  });
  it("keeps metadata", () => {
    expect(assignLot({ ...batch, metadata: { field: "A" } }).metadata).toEqual({ field: "A" });
  });
  it("rejects invalid batches", () => {
    expect(() => assignLot({ ...batch, quantity: -1 })).toThrow();
    expect(() => assignLot({ ...batch, shelfLifeDays: -2 })).toThrow(/after producedAt/);
  });
});

describe("executePlan", () => {
  const components = [
    { inventoryId: "flour", qtyPerUnit: 0.6 },
    { inventoryId: "yeast", qtyPerUnit: 0.01 },
  ];
  const stock = { flour: 100, yeast: 5 };

  it("issues each component and receipts the output with correct deltas", () => {
    const txs = executePlan(activePlan, stock, opts({ components }));
    expect(txs).toHaveLength(3);
    const byItem = Object.fromEntries(txs.map((t) => [t.inventoryId, t]));
    expect(byItem.flour!.qty).toBeCloseTo(-6);
    expect(byItem.flour!.kind).toBe("issue");
    expect(byItem.yeast!.qty).toBeCloseTo(-0.1);
    expect(byItem.bread!.qty).toBe(10);
    expect(byItem.bread!.kind).toBe("receipt");
    for (const t of txs) {
      expect(t.reason).toBe("production");
      expect(t.sourceRef).toBe(PLAN_ID);
      expect(t.actorDid).toBe("did:key:z6MkActor");
      expect(t.createdAt).toBe(NOW.toISOString());
    }
    expect(new Set(txs.map((t) => t.id)).size).toBe(3);
  });

  it("net stock change matches the plan", () => {
    const txs = executePlan(activePlan, stock, opts({ components }));
    const sum = txs.reduce((s, t) => s + t.qty, 0);
    expect(sum).toBeCloseTo(10 - 6 - 0.1);
  });

  it("with no components, only the output receipt is produced", () => {
    const txs = executePlan(activePlan, {}, opts());
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({ inventoryId: "bread", kind: "receipt", qty: 10 });
  });

  it("carries the lot id on the output receipt only", () => {
    const lot = assignLot({
      lotId: LOT_ID, hubId: "h1", inventoryId: "bread", quantity: 10, unit: "kg",
      producedAt: "2026-12-03T00:00:00.000Z",
    });
    const txs = executePlan(activePlan, stock, opts({ components, lot, requireLot: true }));
    expect(txs.find((t) => t.kind === "receipt")!.lotId).toBe(LOT_ID);
    expect(txs.filter((t) => t.kind === "issue").every((t) => t.lotId === undefined)).toBe(true);
  });

  it("omits lotId when lots are not tracked", () => {
    const txs = executePlan(activePlan, {}, opts());
    expect("lotId" in txs[0]!).toBe(false);
  });

  it("uses exactly the available quantity (boundary)", () => {
    expect(() =>
      executePlan(activePlan, { flour: 6, yeast: 0.1 }, opts({ components: [
        { inventoryId: "flour", qtyPerUnit: 0.6 }, { inventoryId: "yeast", qtyPerUnit: 0.01 },
      ] }))
    ).not.toThrow();
  });

  it("rejects a non-active plan", () => {
    for (const status of ["draft", "completed", "cancelled"] as const) {
      expect(() => executePlan({ ...activePlan, status }, stock, opts({ components }))).toThrow(PlanNotExecutable);
    }
  });

  it("reports every shortage and returns nothing", () => {
    let err: unknown;
    try {
      executePlan(activePlan, { flour: 1 }, opts({ components }));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(InsufficientInventory);
    expect((err as InsufficientInventory).shortages).toEqual([
      { inventoryId: "flour", required: 6, available: 1 },
      { inventoryId: "yeast", required: 0.1, available: 0 },
    ]);
  });

  it("requires a lot when lot tracking is on", () => {
    expect(() => executePlan(activePlan, {}, opts({ requireLot: true }))).toThrow(LotRequired);
  });

  it("rejects a lot that does not match the plan", () => {
    const good = {
      lotId: LOT_ID, hubId: "h1", inventoryId: "bread", quantity: 10, unit: "kg",
      producedAt: "2026-12-03T00:00:00.000Z",
    };
    expect(() => executePlan(activePlan, {}, opts({ lot: assignLot({ ...good, inventoryId: "other" }) }))).toThrow(LotMismatch);
    expect(() => executePlan(activePlan, {}, opts({ lot: assignLot({ ...good, quantity: 9 }) }))).toThrow(LotMismatch);
    expect(() => executePlan(activePlan, {}, opts({ lot: assignLot({ ...good, unit: "g" }) }))).toThrow(LotMismatch);
  });

  it("is pure: same inputs give the same output and inputs are not mutated", () => {
    const frozenStock = Object.freeze({ ...stock });
    const frozenPlan = Object.freeze({ ...activePlan });
    const a = executePlan(frozenPlan, frozenStock, opts({ components }));
    const b = executePlan(frozenPlan, frozenStock, opts({ components }));
    expect(a).toEqual(b);
    expect(frozenStock).toEqual(stock);
  });
});
