// TASK-ERP-010 — P2I schemas, tables, fuzz tests
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { lots, productionPlans, inventory, inventoryTransactions } from "../src/db/schema.js";
import {
  LotSchema,
  InventoryTransactionSchema,
  ProductionPlanSchema,
  INVENTORY_TX_REASONS,
  PRODUCTION_PLAN_STATUSES,
} from "../src/plan-to-inventory/schemas.js";

const RUNS = { numRuns: 500 };

// ── Arbitraries ──────────────────────────────────────────────────────────────
const uuid = fc.uuid();
const nonEmpty = fc.string({ minLength: 1, maxLength: 20 }).filter((s) => s.length > 0);
const posNum = fc.double({ min: 1e-6, max: 1e9, noNaN: true });
const dateMs = fc.integer({ min: Date.parse("2000-01-01"), max: Date.parse("2100-01-01") });
const iso = dateMs.map((ms) => new Date(ms).toISOString());
const did = nonEmpty.map((s) => `did:key:${s}`);

const validPlan = fc.record({
  planId: uuid, hubId: nonEmpty, bomId: uuid, targetQty: posNum, unit: nonEmpty,
  scheduledAt: iso, status: fc.constantFrom(...PRODUCTION_PLAN_STATUSES),
});

const validLot = fc
  .record({
    lotId: uuid, hubId: nonEmpty, inventoryId: nonEmpty, quantity: posNum, unit: nonEmpty,
    producedAt: dateMs, expiryGapMs: fc.option(fc.integer({ min: 1, max: 1e10 }), { nil: undefined }),
    metadata: fc.option(fc.dictionary(nonEmpty, fc.string()), { nil: undefined }),
  })
  .map(({ producedAt, expiryGapMs, ...rest }) => ({
    ...rest,
    producedAt: new Date(producedAt).toISOString(),
    ...(expiryGapMs ? { expiresAt: new Date(producedAt + expiryGapMs).toISOString() } : {}),
  }));

const validTx = fc
  .record({
    id: uuid, inventoryId: nonEmpty, reason: fc.constantFrom(...INVENTORY_TX_REASONS),
    mag: posNum, kind: fc.constantFrom("receipt", "issue", "adjustment", "transfer"),
    sign: fc.constantFrom(1, -1),
    lotId: fc.option(uuid, { nil: undefined }),
    sourceRef: fc.option(nonEmpty, { nil: undefined }),
    actorDid: did, createdAt: iso,
  })
  .map(({ mag, sign, kind, ...rest }) => ({
    ...rest,
    kind,
    qty: kind === "receipt" ? mag : kind === "issue" ? -mag : sign * mag,
  }));

// ── Schema tests ─────────────────────────────────────────────────────────────
describe("ERP-010 zod schemas", () => {
  it("fixtures: valid parses, invalid throws", () => {
    const plan = { planId: randomUUID(), hubId: "h", bomId: randomUUID(), targetQty: 10, unit: "kg", scheduledAt: new Date().toISOString(), status: "draft" };
    expect(ProductionPlanSchema.parse(plan)).toEqual(plan);
    expect(() => ProductionPlanSchema.parse({ ...plan, targetQty: 0 })).toThrow();
    expect(() => ProductionPlanSchema.parse({ ...plan, status: "weird" })).toThrow();

    const lot = { lotId: randomUUID(), hubId: "h", inventoryId: "i", quantity: 5, unit: "kg", producedAt: "2026-01-01T00:00:00.000Z" };
    expect(LotSchema.parse(lot)).toEqual(lot);
    expect(() => LotSchema.parse({ ...lot, quantity: -1 })).toThrow();
    expect(() => LotSchema.parse({ ...lot, expiresAt: "2025-01-01T00:00:00.000Z" })).toThrow(/after producedAt/);

    const tx = { id: randomUUID(), inventoryId: "i", kind: "receipt", reason: "purchase", qty: 3, actorDid: "did:key:z6Mk", createdAt: "2026-01-01T00:00:00.000Z" };
    expect(InventoryTransactionSchema.parse(tx)).toEqual(tx);
    expect(() => InventoryTransactionSchema.parse({ ...tx, qty: 0 })).toThrow();
    expect(() => InventoryTransactionSchema.parse({ ...tx, qty: -3 })).toThrow(/receipt/);
    expect(() => InventoryTransactionSchema.parse({ ...tx, kind: "issue" })).toThrow(/issue/);
    expect(() => InventoryTransactionSchema.parse({ ...tx, qty: Infinity })).toThrow();
  });

  it("fuzz: ProductionPlan accepts every valid plan", () => {
    fc.assert(fc.property(validPlan, (p) => ProductionPlanSchema.safeParse(p).success), RUNS);
  });
  it("fuzz: Lot accepts every valid lot", () => {
    fc.assert(fc.property(validLot, (l) => LotSchema.safeParse(l).success), RUNS);
  });
  it("fuzz: InventoryTransaction accepts every valid transaction", () => {
    fc.assert(fc.property(validTx, (t) => InventoryTransactionSchema.safeParse(t).success), RUNS);
  });

  it("fuzz: arbitrary junk is never accepted", () => {
    fc.assert(
      fc.property(fc.anything(), (x) =>
        !ProductionPlanSchema.safeParse(x).success &&
        !LotSchema.safeParse(x).success &&
        !InventoryTransactionSchema.safeParse(x).success
      ),
      RUNS
    );
  });

  it("fuzz: breaking one field of a valid object is always rejected", () => {
    fc.assert(
      fc.property(validPlan, fc.constantFrom("planId", "bomId", "targetQty", "scheduledAt", "status"), (p, field) =>
        !ProductionPlanSchema.safeParse({ ...p, [field]: field === "targetQty" ? -1 : "bad" }).success
      ),
      RUNS
    );
    fc.assert(
      fc.property(validLot, fc.constantFrom("lotId", "quantity", "producedAt"), (l, field) =>
        !LotSchema.safeParse({ ...l, [field]: field === "quantity" ? 0 : "bad" }).success
      ),
      RUNS
    );
    fc.assert(
      fc.property(validTx, fc.constantFrom("id", "kind", "reason", "qty", "actorDid", "createdAt"), (t, field) =>
        !InventoryTransactionSchema.safeParse({ ...t, [field]: field === "qty" ? Number.NaN : "bad" }).success
      ),
      RUNS
    );
  });
});

// ── Table tests ──────────────────────────────────────────────────────────────
describe("ERP-010 tables", () => {
  function setup() {
    const db = createErpDb(":memory:");
    runMigrations(db);
    db.insert(inventory).values({
      id: "inv1", hubId: "h", sku: "FLOUR", description: "Flour", unit: "kg", updatedAt: "x",
    }).run();
    return db;
  }

  it("stores a lot and a plan; defaults plan status to draft", () => {
    const db = setup();
    db.insert(lots).values({
      lotId: randomUUID(), hubId: "h", inventoryId: "inv1", quantity: 10, unit: "kg",
      producedAt: "2026-01-01T00:00:00.000Z", createdAt: "x",
    }).run();
    db.insert(productionPlans).values({
      planId: "p1", hubId: "h", bomId: randomUUID(), targetQty: 5, unit: "kg",
      scheduledAt: "2026-01-02T00:00:00.000Z", createdAt: "x", updatedAt: "x",
    }).run();
    expect(db.select().from(lots).all()).toHaveLength(1);
    expect(db.select().from(productionPlans).get()!.status).toBe("draft");
  });

  it("enforces the lot inventory foreign key", () => {
    const db = setup();
    expect(() =>
      db.insert(lots).values({
        lotId: randomUUID(), hubId: "h", inventoryId: "missing", quantity: 1, unit: "kg",
        producedAt: "x", createdAt: "x",
      }).run()
    ).toThrow();
  });

  it("enforces CHECK constraints on quantity and status", () => {
    const db = setup();
    expect(() =>
      db.insert(lots).values({
        lotId: randomUUID(), hubId: "h", inventoryId: "inv1", quantity: 0, unit: "kg",
        producedAt: "x", createdAt: "x",
      }).run()
    ).toThrow();
    const plan = { hubId: "h", bomId: "b", unit: "kg", scheduledAt: "x", createdAt: "x", updatedAt: "x" };
    expect(() => db.insert(productionPlans).values({ ...plan, planId: "a", targetQty: -1 }).run()).toThrow();
    expect(() => db.insert(productionPlans).values({ ...plan, planId: "b", targetQty: 1, status: "bogus" }).run()).toThrow();
  });

  it("inventory_transactions carries the reason column", () => {
    const db = setup();
    db.insert(inventoryTransactions).values({
      id: randomUUID(), inventoryId: "inv1", kind: "receipt", reason: "purchase", qty: 4,
      actorDid: "did:key:z6Mk", createdAt: "x",
    }).run();
    expect(db.select().from(inventoryTransactions).get()!.reason).toBe("purchase");
  });
});
