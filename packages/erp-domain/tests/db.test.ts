// ERP Domain — SQLite schema integration test
// Verifies: O2C orders, line items, inventory, supply chain events
import { describe, it, expect } from "vitest";
import { createErpDb } from "../src/db/client.js";
import { orders, orderLines, orderEvents, inventory, inventoryTransactions } from "../src/db/schema.js";
import { eq } from "drizzle-orm";

function makeDb() {
  const db = createErpDb(":memory:");
  const sqlite = (db as any).session.client;
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS outbound_b2b_queue (
      id TEXT PRIMARY KEY, from_hub TEXT NOT NULL, to_hub TEXT NOT NULL,
      module TEXT NOT NULL, transaction_id TEXT NOT NULL UNIQUE,
      payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      idempotency_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
      sent_at TEXT, fail_reason TEXT
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, from_hub TEXT NOT NULL, to_hub TEXT NOT NULL,
      vertical TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      accepted_at TEXT, completed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS order_lines (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      sku TEXT NOT NULL, description TEXT NOT NULL, quantity REAL NOT NULL,
      unit_price_minor INTEGER NOT NULL, line_total_minor INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS order_events (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id),
      from_status TEXT NOT NULL, to_status TEXT NOT NULL,
      actor_did TEXT NOT NULL, actor_role TEXT NOT NULL,
      note TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS purchase_orders (
      id TEXT PRIMARY KEY, hub_id TEXT NOT NULL, supplier_did TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft', total_minor INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'ZAR', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS purchase_order_lines (
      id TEXT PRIMARY KEY, po_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
      sku TEXT NOT NULL, description TEXT NOT NULL, quantity REAL NOT NULL,
      unit_price_minor INTEGER NOT NULL, line_total_minor INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS grns (
      id TEXT PRIMARY KEY, po_id TEXT NOT NULL REFERENCES purchase_orders(id),
      received_by TEXT NOT NULL, received_at TEXT NOT NULL, notes TEXT
    );
    CREATE TABLE IF NOT EXISTS inventory (
      id TEXT PRIMARY KEY, hub_id TEXT NOT NULL, sku TEXT NOT NULL,
      description TEXT NOT NULL, qty_on_hand REAL NOT NULL DEFAULT 0,
      unit TEXT NOT NULL DEFAULT 'ea', lot_tracked INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS inventory_transactions (
      id TEXT PRIMARY KEY, inventory_id TEXT NOT NULL REFERENCES inventory(id),
      kind TEXT NOT NULL, qty REAL NOT NULL, lot_id TEXT,
      source_ref TEXT, actor_did TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shipment_events (
      id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL, from_hub TEXT NOT NULL,
      to_hub TEXT NOT NULL, event_kind TEXT NOT NULL, location TEXT,
      signed_by TEXT NOT NULL, created_at TEXT NOT NULL
    );
  `);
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
