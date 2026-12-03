// End to end: ERP dispatchPurchaseOrder -> bus command -> p2p-core send -> transport
import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { createPO } from "../src/procure-to-pay/rules.js";
import { savePurchaseOrder, dispatchPurchaseOrder } from "../src/procure-to-pay/service.js";
import { createEventBus } from "@sapps/p2p-core-src/messaging/bus.js";
import { startSendSubscriber } from "@sapps/p2p-core-src/messaging/dispatch.js";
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
});
