// TASK-ERP-012 — P2I persistence, CRDT events, outbox replay, replication
import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { crdtChanges, inventory, inventoryTransactions, lots } from "../src/db/schema.js";
import {
  applyInventoryTransactions,
  receiveRemoteChanges,
  drainChangeOutbox,
  pendingChangeCount,
  NegativeStock,
  InventoryItemNotFound,
  InvalidRemoteChange,
  type OutboxChange,
} from "../src/plan-to-inventory/service.js";
import {
  appendTransaction,
  emptyLedger,
  ledgerDocId,
  loadLedger,
  transactionsOf,
} from "../src/plan-to-inventory/ledger.js";
import { assignLot, createProductionPlan, executePlan } from "../src/plan-to-inventory/rules.js";
import type { InventoryTransaction } from "../src/plan-to-inventory/schemas.js";

const NOW = new Date("2026-12-03T10:00:00.000Z");
const ACTOR = "did:key:z6MkActor";

function makeHub(stock: Record<string, number> = {}) {
  const db = createErpDb(":memory:");
  runMigrations(db);
  for (const id of ["flour", "bread", "other"]) {
    db.insert(inventory).values({
      id, hubId: "h1", sku: id.toUpperCase(), description: id, qtyOnHand: stock[id] ?? 0,
      unit: "kg", updatedAt: "x",
    }).run();
  }
  return db;
}

const tx = (over: Partial<InventoryTransaction> = {}): InventoryTransaction => ({
  id: randomUUID(), inventoryId: "bread", kind: "receipt", reason: "purchase", qty: 5,
  actorDid: ACTOR, createdAt: NOW.toISOString(), ...over,
});

const onHand = (db: ReturnType<typeof makeHub>, id: string) =>
  db.select().from(inventory).where(eq(inventory.id, id)).get()!.qtyOnHand;
const changes = (db: ReturnType<typeof makeHub>) => db.select().from(crdtChanges).all();

describe("applyInventoryTransactions", () => {
  it("applies an executed plan: stock, rows, lot, and one pending change per transaction", () => {
    const db = makeHub({ flour: 100 });
    const plan = { ...createProductionPlan({
      planId: randomUUID(), hubId: "h1", bomId: randomUUID(), targetQty: 10, unit: "kg",
      scheduledAt: "2026-12-04T08:00:00.000Z",
    }), status: "active" as const };
    const lot = assignLot({
      lotId: randomUUID(), hubId: "h1", inventoryId: "bread", quantity: 10, unit: "kg",
      producedAt: NOW.toISOString(),
    });
    const txs = executePlan(plan, { flour: 100 }, {
      outputInventoryId: "bread", components: [{ inventoryId: "flour", qtyPerUnit: 0.6 }],
      lot, requireLot: true, actorDid: ACTOR, now: NOW, newId: randomUUID,
    });

    const applied = applyInventoryTransactions(db, txs, { lots: [lot], now: NOW });

    expect(applied).toHaveLength(2);
    expect(onHand(db, "flour")).toBeCloseTo(94);
    expect(onHand(db, "bread")).toBe(10);
    expect(db.select().from(inventoryTransactions).all()).toHaveLength(2);
    expect(db.select().from(lots).all()).toHaveLength(1);
    const receipt = db.select().from(inventoryTransactions).where(eq(inventoryTransactions.inventoryId, "bread")).get()!;
    expect(receipt.lotId).toBe(lot.lotId);
    expect(changes(db)).toHaveLength(2);
    expect(changes(db).every((c) => c.status === "pending" && c.origin === "local")).toBe(true);
    expect(new Set(changes(db).map((c) => c.docId))).toEqual(new Set(["inventory:flour", "inventory:bread"]));
  });

  it("rolls back everything when stock would go negative", () => {
    const db = makeHub({ flour: 1 });
    const ok = tx({ inventoryId: "bread" });
    const bad = tx({ inventoryId: "flour", kind: "issue", qty: -5, reason: "production" });
    expect(() => applyInventoryTransactions(db, [ok, bad])).toThrow(NegativeStock);
    expect(onHand(db, "bread")).toBe(0);
    expect(onHand(db, "flour")).toBe(1);
    expect(db.select().from(inventoryTransactions).all()).toHaveLength(0);
    expect(changes(db)).toHaveLength(0);
  });

  it("rolls back on an unknown inventory item", () => {
    const db = makeHub();
    expect(() => applyInventoryTransactions(db, [tx(), tx({ inventoryId: "ghost" })])).toThrow(InventoryItemNotFound);
    expect(db.select().from(inventoryTransactions).all()).toHaveLength(0);
  });

  it("rejects an invalid transaction before writing", () => {
    const db = makeHub();
    expect(() => applyInventoryTransactions(db, [tx({ qty: 0 })])).toThrow();
    expect(changes(db)).toHaveLength(0);
  });

  it("is idempotent: re-applying a transaction changes nothing", () => {
    const db = makeHub();
    const t = tx();
    expect(applyInventoryTransactions(db, [t])).toEqual([t.id]);
    expect(applyInventoryTransactions(db, [t])).toEqual([]);
    expect(onHand(db, "bread")).toBe(5);
    expect(changes(db)).toHaveLength(1);
  });

  it("builds a causal chain of changes per item", () => {
    const db = makeHub();
    applyInventoryTransactions(db, [tx(), tx(), tx()]);
    const rows = changes(db).sort((a, b) => a.seq - b.seq);
    const doc = loadLedger(rows.map((r) => new Uint8Array(r.change)));
    expect(transactionsOf(doc)).toHaveLength(3);
  });
});

describe("island mode and outbox replay", () => {
  it("local mutations work offline and stay pending", () => {
    const db = makeHub();
    applyInventoryTransactions(db, [tx(), tx()]);
    expect(pendingChangeCount(db)).toBe(2);
    expect(onHand(db, "bread")).toBe(10);
  });

  it("drains pending changes in order and marks them sent", async () => {
    const db = makeHub();
    applyInventoryTransactions(db, [tx(), tx(), tx()]);
    const seen: OutboxChange[] = [];
    const result = await drainChangeOutbox(db, async (c) => { seen.push(c); }, () => NOW);

    expect(result).toEqual({ sent: 3, failed: false });
    expect(seen.map((c) => c.hash)).toEqual(changes(db).sort((a, b) => a.seq - b.seq).map((r) => r.hash));
    expect(pendingChangeCount(db)).toBe(0);
    expect(changes(db)[0]!.sentAt).toBe(NOW.toISOString());
    expect((await drainChangeOutbox(db, async () => {})).sent).toBe(0);
  });

  it("stops at the first failure, keeps the rest pending, and resumes later", async () => {
    const db = makeHub();
    applyInventoryTransactions(db, [tx(), tx(), tx()]);
    let n = 0;
    const flaky = vi.fn(async () => { if (++n === 2) throw new Error("offline"); });

    expect(await drainChangeOutbox(db, flaky)).toEqual({ sent: 1, failed: true });
    expect(flaky).toHaveBeenCalledTimes(2);
    expect(pendingChangeCount(db)).toBe(2);

    expect(await drainChangeOutbox(db, async () => {})).toEqual({ sent: 2, failed: false });
    expect(pendingChangeCount(db)).toBe(0);
  });
});

describe("replication between replicas", () => {
  async function ship(from: ReturnType<typeof makeHub>, to: ReturnType<typeof makeHub>) {
    return drainChangeOutbox(from, async (c) => { receiveRemoteChanges(to, c.docId, [c.change], NOW); });
  }

  it("a second replica converges on stock, history and lot id", async () => {
    const a = makeHub();
    const b = makeHub();
    const lotId = randomUUID();
    applyInventoryTransactions(a, [
      tx({ qty: 10, lotId }),
      tx({ kind: "issue", reason: "sale", qty: -4 }),
    ]);
    await ship(a, b);

    expect(onHand(b, "bread")).toBe(6);
    expect(b.select().from(inventoryTransactions).all()).toHaveLength(2);
    expect(b.select().from(inventoryTransactions).all().find((t) => t.kind === "receipt")!.lotId).toBe(lotId);
    expect(pendingChangeCount(b)).toBe(0); // remote changes are not re-broadcast
    expect(changes(b).every((c) => c.origin === "remote" && c.status === "applied")).toBe(true);
  });

  it("redelivery is idempotent", async () => {
    const a = makeHub();
    const b = makeHub();
    applyInventoryTransactions(a, [tx({ qty: 7 })]);
    const row = changes(a)[0]!;
    const change = new Uint8Array(row.change);
    expect(receiveRemoteChanges(b, row.docId, [change], NOW)).toHaveLength(1);
    expect(receiveRemoteChanges(b, row.docId, [change], NOW)).toHaveLength(0);
    expect(onHand(b, "bread")).toBe(7);
    expect(changes(b)).toHaveLength(1);
  });

  it("concurrent offline edits on both replicas converge (set-union)", async () => {
    const a = makeHub();
    const b = makeHub();
    applyInventoryTransactions(a, [tx({ qty: 3 }), tx({ qty: 4 })]);
    applyInventoryTransactions(b, [tx({ qty: 10 })]);

    await ship(a, b);
    await ship(b, a);

    expect(onHand(a, "bread")).toBe(17);
    expect(onHand(b, "bread")).toBe(17);
    const ids = (db: ReturnType<typeof makeHub>) =>
      db.select().from(inventoryTransactions).all().map((t) => t.id).sort();
    expect(ids(a)).toEqual(ids(b));

    const docOf = (db: ReturnType<typeof makeHub>) =>
      transactionsOf(loadLedger(changes(db).sort((x, y) => x.seq - y.seq).map((r) => new Uint8Array(r.change))))
        .map((t) => t.id).sort();
    expect(docOf(a)).toEqual(docOf(b));
  });

  it("accepts history that nets out only after reordering (no negative-stock rejection)", () => {
    const a = makeHub();
    const b = makeHub();
    applyInventoryTransactions(a, [tx({ qty: 10 }), tx({ kind: "issue", reason: "sale", qty: -6 })]);
    const all = changes(a).sort((x, y) => x.seq - y.seq).map((r) => new Uint8Array(r.change));
    receiveRemoteChanges(b, "inventory:bread", all, NOW);
    expect(onHand(b, "bread")).toBe(4);
  });
});

describe("untrusted remote changes", () => {
  const forge = (inventoryId: string, t: Partial<InventoryTransaction>) => {
    const { change } = appendTransaction(emptyLedger(), { ...tx(), inventoryId, ...t } as InventoryTransaction);
    return change;
  };

  it("rejects an unknown document id", () => {
    const db = makeHub();
    expect(() => receiveRemoteChanges(db, "orders:1", [forge("bread", {})])).toThrow(InvalidRemoteChange);
  });

  it("rejects a transaction filed under another item's document", () => {
    const db = makeHub();
    expect(() => receiveRemoteChanges(db, ledgerDocId("bread"), [forge("flour", {})])).toThrow(/belongs to 'flour'/);
    expect(onHand(db, "flour")).toBe(0);
  });

  it("rejects malformed transactions and leaves the database unchanged", () => {
    const db = makeHub();
    expect(() => receiveRemoteChanges(db, ledgerDocId("bread"), [forge("bread", { qty: 0 })])).toThrow(InvalidRemoteChange);
    expect(db.select().from(inventoryTransactions).all()).toHaveLength(0);
    expect(changes(db)).toHaveLength(0);
  });

  it("rejects garbage bytes", () => {
    const db = makeHub();
    expect(() => receiveRemoteChanges(db, ledgerDocId("bread"), [new Uint8Array([1, 2, 3])])).toThrow(InvalidRemoteChange);
  });

  it("rejects a transaction for an item this hub does not have", () => {
    const db = makeHub();
    expect(() => receiveRemoteChanges(db, ledgerDocId("ghost"), [forge("ghost", {})])).toThrow(InventoryItemNotFound);
    expect(changes(db)).toHaveLength(0);
  });
});

describe("ledger (pure)", () => {
  it("refuses a duplicate transaction id", () => {
    const t = tx();
    const { doc } = appendTransaction(emptyLedger(), t);
    expect(() => appendTransaction(doc, t)).toThrow(/already present/);
  });

  it("does not mutate the previous document", () => {
    const before = emptyLedger();
    appendTransaction(before, tx());
    expect(transactionsOf(before)).toHaveLength(0);
  });
});
