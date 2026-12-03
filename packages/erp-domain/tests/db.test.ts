// ERP Domain — SQLite schema integration tests (ERP-001)
// Verifies: drizzle migrations, O2C orders, line items, inventory.
import { describe, it, expect } from "vitest";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { orders, orderLines, orderEvents, inventory, inventoryTransactions } from "../src/db/schema.js";
import { eq } from "drizzle-orm";

function makeDb() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  return db;
}

describe("erp domain schema", () => {
  it("creates an order with line items", async () => {
    const db = makeDb();

    await db.insert(orders).values({
      id: "ord-001",
      fromHub: "did:key:seller",
      toHub: "did:key:buyer",
      vertical: "Reseller",
      status: "open",
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    });

    await db.insert(orderLines).values([
      { id: "ol-001", orderId: "ord-001", sku: "SKU-A", description: "Widget A", quantity: 10, unitPriceMinor: 5000, lineTotal: 50000 },
      { id: "ol-002", orderId: "ord-001", sku: "SKU-B", description: "Widget B", quantity: 5,  unitPriceMinor: 8000, lineTotal: 40000 },
    ]);

    const lines = await db.select().from(orderLines).where(eq(orderLines.orderId, "ord-001"));
    expect(lines).toHaveLength(2);
    expect(lines.reduce((s, l) => s + l.lineTotal, 0)).toBe(90000); // R900.00
  });

  it("appends order state transition events", async () => {
    const db = makeDb();

    await db.insert(orders).values({
      id: "ord-002", fromHub: "did:key:s", toHub: "did:key:b",
      vertical: "Manufacturer", status: "open",
      createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z",
    });

    await db.insert(orderEvents).values({
      id: "oe-001", orderId: "ord-002",
      fromStatus: "open", toStatus: "accepted",
      actorDid: "did:key:b", actorRole: "toHub",
      createdAt: "2024-01-02T00:00:00Z",
    });

    const events = await db.select().from(orderEvents).where(eq(orderEvents.orderId, "ord-002"));
    expect(events).toHaveLength(1);
    expect(events[0]?.toStatus).toBe("accepted");
  });

  it("tracks inventory and transactions", async () => {
    const db = makeDb();

    await db.insert(inventory).values({
      id: "inv-001", hubId: "did:key:farm", sku: "WHEAT-1KG",
      description: "Wheat 1kg", qtyOnHand: 0, unit: "kg",
      lotTracked: false, updatedAt: "2024-01-01T00:00:00Z",
    });

    await db.insert(inventoryTransactions).values({
      id: "it-001", inventoryId: "inv-001",
      kind: "receipt", qty: 500,
      actorDid: "did:key:farm", createdAt: "2024-01-01T00:00:00Z",
    });

    const txs = await db.select().from(inventoryTransactions).where(eq(inventoryTransactions.inventoryId, "inv-001"));
    expect(txs).toHaveLength(1);
    expect(txs[0]?.qty).toBe(500);
    expect(txs[0]?.kind).toBe("receipt");
  });
});
