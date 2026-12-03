// End to end: ERP dispatchPurchaseOrder -> bus command -> p2p-core send -> transport
import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { createPO } from "../src/procure-to-pay/rules.js";
import { savePurchaseOrder, dispatchPurchaseOrder } from "../src/procure-to-pay/service.js";
import { createEventBus } from "@sapps/p2p-core-src/messaging/bus.js";
import { startSendSubscriber, receiveEnvelope } from "@sapps/p2p-core-src/messaging/dispatch.js";
import { startB2BRouter } from "../src/shared/b2bHandler.js";
import { initOutboundQueue } from "@sapps/p2p-core-src/messaging/outboundQueue.js";
import { generateKeyPair, publicKeyToDID, verifyEnvelope } from "@sapps/p2p-core-src/identity/did.js";

describe("PO dispatch reaches the P2P transport", () => {
  it("the ERP's bus command is signed and handed to the transport", async () => {
    const kp = generateKeyPair();
    const farm = publicKeyToDID(kp.publicKey);
    const supplier = publicKeyToDID(generateKeyPair().publicKey);

    const bus = createEventBus();
    const queue = new Database(":memory:");
    initOutboundQueue(queue);
    const transport = vi.fn(async () => {});
    startSendSubscriber({ privateKey: kp.privateKey, publicKey: kp.publicKey, db: queue, bus, transport });

    const db = createErpDb(":memory:");
    runMigrations(db);
    const po = createPO({
      id: randomUUID(), hubId: "farm", supplierDid: supplier, currency: "ZAR", now: new Date("2026-12-01T00:00:00.000Z"),
      lines: [{ id: randomUUID(), sku: "SEED", description: "Seed", quantity: 2, unitPriceMinor: 100 }],
    });
    savePurchaseOrder(db, po);

    const message = dispatchPurchaseOrder(db, po.id, { bus, fromHubDid: farm, vertical: "Farm" });
    await new Promise((r) => setTimeout(r, 0));

    expect(transport).toHaveBeenCalledTimes(1);
    const [to, json] = (transport.mock.calls[0] as unknown) as [string, string];
    expect(to).toBe(supplier);
    expect(verifyEnvelope(JSON.parse(json))).toEqual(message);
  });

  it("two hubs: a PO sent by the farm reaches the supplier's ERP router, with no shared database", async () => {
    const farmKey = generateKeyPair();
    const supplierKey = generateKeyPair();
    const farm = publicKeyToDID(farmKey.publicKey);
    const supplier = publicKeyToDID(supplierKey.publicKey);

    // Supplier side: receives wire strings, routes by module into its ERP.
    const supplierBus = createEventBus();
    const onP2P = vi.fn();
    startB2BRouter(supplierBus, { P2P: onP2P, O2C: vi.fn(), SupplyChain: vi.fn() });

    // Farm side: the transport hands the wire string straight to the supplier.
    const farmBus = createEventBus();
    const queue = new Database(":memory:");
    initOutboundQueue(queue);
    startSendSubscriber({
      privateKey: farmKey.privateKey, publicKey: farmKey.publicKey, db: queue, bus: farmBus,
      transport: async (_to, wire) => { receiveEnvelope(wire, { bus: supplierBus }); },
    });

    const farmDb = createErpDb(":memory:");
    runMigrations(farmDb);
    const po = createPO({
      id: randomUUID(), hubId: "farm", supplierDid: supplier, currency: "ZAR", now: new Date("2026-12-01T00:00:00.000Z"),
      lines: [{ id: randomUUID(), sku: "SEED", description: "Seed", quantity: 2, unitPriceMinor: 100 }],
    });
    savePurchaseOrder(farmDb, po);
    dispatchPurchaseOrder(farmDb, po.id, { bus: farmBus, fromHubDid: farm, vertical: "Farm" });
    await new Promise((r) => setTimeout(r, 0));

    expect(onP2P).toHaveBeenCalledTimes(1);
    expect(onP2P).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: po.id, fromHub: farm, module: "P2P", vertical: "Farm",
        payload: { kind: "PurchaseOrder", purchaseOrder: po },
      })
    );
  });
});
