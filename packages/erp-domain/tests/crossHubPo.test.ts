// Cross-Hub round trip: buyer dispatches a PO, supplier stores it and acknowledges,
// buyer's PO becomes `acknowledged`. Two hubs, two databases, real signing and validation.
import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createEventBus, type EventBus } from "@sapps/p2p-core-src/messaging/bus.js";
import { startSendSubscriber, receiveEnvelope } from "@sapps/p2p-core-src/messaging/dispatch.js";
import { initOutboundQueue } from "@sapps/p2p-core-src/messaging/outboundQueue.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { inboundPurchaseOrderLines, inboundPurchaseOrders, purchaseOrders } from "../src/db/schema.js";
import { startB2BRouter } from "../src/shared/b2bHandler.js";
import { createPO } from "../src/procure-to-pay/rules.js";
import { savePurchaseOrder, dispatchPurchaseOrder, PoNotFound } from "../src/procure-to-pay/service.js";
import {
  createP2PHandler, receivePurchaseOrder, applyPoAcknowledgement, buildPoAckMessage,
  InvalidInboundPo, ConflictingInboundPo, UnauthorizedAck,
} from "../src/procure-to-pay/inbound.js";

type Hub = ReturnType<typeof makeHub>;
const network = new Map<string, Hub>();

function makeHub(vertical: "Farm" | "Manufacturer" | "Reseller") {
  const key = generateKeyPair();
  const did = publicKeyToDID(key.publicKey);
  const db = createErpDb(":memory:");
  runMigrations(db);
  const bus: EventBus = createEventBus();
  const queue = new Database(":memory:");
  initOutboundQueue(queue);
  const errors: unknown[] = [];
  const hub = { key, did, db, bus, errors, vertical };
  startSendSubscriber({
    signer: keyPairSigner(key), db: queue, bus,
    // The "network": hand the wire string to the addressed hub's receive pipeline.
    transport: async (to, wire) => {
      const peer = network.get(to);
      if (!peer) throw new Error("peer unreachable");
      receiveEnvelope(wire, { bus: peer.bus, hubDid: peer.did });
    },
  });
  const noop = vi.fn();
  startB2BRouter(
    bus,
    { P2P: createP2PHandler(db, { myDid: did, vertical, bus, newId: randomUUID }), O2C: noop, SupplyChain: noop },
    { onError: (e) => errors.push(e) }
  );
  network.set(did, hub);
  return hub;
}

const settle = () => new Promise((r) => setTimeout(r, 20));

function newPo(buyer: Hub, supplierDid: string, qty = 3) {
  const po = createPO({
    id: randomUUID(), hubId: "buyer-local-id", supplierDid, currency: "ZAR", now: new Date("2026-12-01T00:00:00.000Z"),
    lines: [
      { id: randomUUID(), sku: "STEEL", description: "Steel bar", quantity: qty, unitPriceMinor: 1_200 },
      { id: randomUUID(), sku: "BOLT", description: "Bolt", quantity: 100, unitPriceMinor: 15 },
    ],
  });
  savePurchaseOrder(buyer.db, po);
  return po;
}

const status = (hub: Hub, id: string) => hub.db.select().from(purchaseOrders).where(eq(purchaseOrders.id, id)).get()!.status;

describe("cross-hub PO round trip", () => {
  it("farm -> manufacturer: PO stored on the supplier, acknowledgement returns, buyer PO acknowledged", async () => {
    const farm = makeHub("Farm");
    const maker = makeHub("Manufacturer");
    const po = newPo(farm, maker.did);

    dispatchPurchaseOrder(farm.db, po.id, { bus: farm.bus, fromHubDid: farm.did, vertical: "Farm" });
    await settle();

    // Supplier persisted it, keyed by the authenticated buyer DID.
    const stored = maker.db.select().from(inboundPurchaseOrders).all();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      buyerDid: farm.did, poId: po.id, supplierDid: maker.did, currency: "ZAR",
      totalMinor: po.totalMinor, status: "received", issuedAt: po.createdAt,
    });
    const lines = maker.db.select().from(inboundPurchaseOrderLines).all();
    expect(lines.map((l) => l.sku).sort()).toEqual(["BOLT", "STEEL"]);
    expect(lines.reduce((s, l) => s + l.lineTotalMinor, 0)).toBe(po.totalMinor);

    // Acknowledgement came back and moved the buyer's PO.
    expect(status(farm, po.id)).toBe("acknowledged");
    expect(farm.errors).toEqual([]);
    expect(maker.errors).toEqual([]);
  });

  it("keeps the two hubs' databases separate", async () => {
    const farm = makeHub("Farm");
    const maker = makeHub("Manufacturer");
    const po = newPo(farm, maker.did);
    dispatchPurchaseOrder(farm.db, po.id, { bus: farm.bus, fromHubDid: farm.did, vertical: "Farm" });
    await settle();

    expect(farm.db).not.toBe(maker.db);
    expect(maker.db.select().from(purchaseOrders).all()).toHaveLength(0); // buyer's table untouched
    expect(farm.db.select().from(inboundPurchaseOrders).all()).toHaveLength(0); // supplier's table untouched
  });

  it("a replayed PO is stored once and acknowledged again", async () => {
    const farm = makeHub("Farm");
    const maker = makeHub("Manufacturer");
    const po = newPo(farm, maker.did);
    const msg = dispatchPurchaseOrder(farm.db, po.id, { bus: farm.bus, fromHubDid: farm.did, vertical: "Farm" });
    await settle();
    farm.bus.emit("B2BSendRequested", { toHubDID: maker.did, message: { ...msg, timestamp: new Date().toISOString() } });
    await settle();

    expect(maker.db.select().from(inboundPurchaseOrders).all()).toHaveLength(1);
    expect(maker.db.select().from(inboundPurchaseOrderLines).all()).toHaveLength(2);
    expect(status(farm, po.id)).toBe("acknowledged");
    expect(maker.errors).toEqual([]);
  });

  it("ignores an acknowledgement from a Hub that is not the supplier", async () => {
    const farm = makeHub("Farm");
    const maker = makeHub("Manufacturer");
    const mallory = makeHub("Reseller");
    const po = newPo(farm, maker.did);
    // Dispatch succeeds but we intercept before the real supplier acks by sending to nobody: use a fresh PO.
    network.delete(maker.did);
    dispatchPurchaseOrder(farm.db, po.id, { bus: farm.bus, fromHubDid: farm.did, vertical: "Farm" });
    await settle();
    expect(status(farm, po.id)).toBe("pending");

    mallory.bus.emit("B2BSendRequested", {
      toHubDID: farm.did,
      message: buildPoAckMessage(po.id, {
        fromHubDid: mallory.did, toHubDid: farm.did, vertical: "Reseller", transactionId: randomUUID(), now: new Date(),
      }),
    });
    await settle();

    expect(status(farm, po.id)).toBe("pending");
    expect(farm.errors[0]).toBeInstanceOf(UnauthorizedAck);
  });

  it("when the supplier is offline the PO stays pending (queued), not lost", async () => {
    const farm = makeHub("Farm");
    const maker = makeHub("Manufacturer");
    const po = newPo(farm, maker.did);
    network.delete(maker.did);
    dispatchPurchaseOrder(farm.db, po.id, { bus: farm.bus, fromHubDid: farm.did, vertical: "Farm" });
    await settle();
    expect(status(farm, po.id)).toBe("pending");
    expect(farm.errors).toEqual([]); // queued for retry, not an error
  });
});

describe("receivePurchaseOrder", () => {
  const buyer = "did:key:z6MkBuyer";
  const me = "did:key:z6MkMe";
  const make = (over: Record<string, unknown> = {}) => {
    const po = createPO({
      id: randomUUID(), hubId: "b", supplierDid: me, currency: "ZAR", now: new Date("2026-12-01T00:00:00.000Z"),
      lines: [{ id: randomUUID(), sku: "S", description: "S", quantity: 2, unitPriceMinor: 50 }],
    });
    return { po: { ...po, ...over } as typeof po };
  };
  const payload = (po: unknown) => ({ kind: "PurchaseOrder", purchaseOrder: po });
  const db = () => { const d = createErpDb(":memory:"); runMigrations(d); return d; };

  it("stores a valid PO and reports duplicate on identical re-delivery", () => {
    const d = db();
    const { po } = make();
    expect(receivePurchaseOrder(d, buyer, payload(po), { myDid: me }).duplicate).toBe(false);
    expect(receivePurchaseOrder(d, buyer, payload(po), { myDid: me }).duplicate).toBe(true);
    expect(d.select().from(inboundPurchaseOrders).all()).toHaveLength(1);
  });

  it("rejects a PO addressed to another supplier, from itself, malformed, or the wrong kind", () => {
    const d = db();
    const { po } = make();
    expect(() => receivePurchaseOrder(d, buyer, payload({ ...po, supplierDid: "did:key:z6MkOther" }), { myDid: me })).toThrow(/different supplier/);
    expect(() => receivePurchaseOrder(d, me, payload(po), { myDid: me })).toThrow(/itself/);
    expect(() => receivePurchaseOrder(d, buyer, payload({ ...po, totalMinor: 1 }), { myDid: me })).toThrow(InvalidInboundPo);
    expect(() => receivePurchaseOrder(d, buyer, payload(null), { myDid: me })).toThrow(InvalidInboundPo);
    expect(() => receivePurchaseOrder(d, buyer, { kind: "Other" }, { myDid: me })).toThrow(/not a PurchaseOrder/);
    expect(() => receivePurchaseOrder(d, buyer, "junk", { myDid: me })).toThrow(InvalidInboundPo);
    expect(d.select().from(inboundPurchaseOrders).all()).toHaveLength(0);
  });

  it("rejects the same PO id with different content, and leaves the first copy intact", () => {
    const d = db();
    const { po } = make();
    receivePurchaseOrder(d, buyer, payload(po), { myDid: me });
    const changed = createPO({
      id: po.id, hubId: "b", supplierDid: me, currency: "ZAR", now: new Date("2026-12-01T00:00:00.000Z"),
      lines: [{ id: po.lines[0]!.id, sku: "S", description: "S", quantity: 2, unitPriceMinor: 5_000 }],
    });
    expect(() => receivePurchaseOrder(d, buyer, payload(changed), { myDid: me })).toThrow(ConflictingInboundPo);
    expect(d.select().from(inboundPurchaseOrders).get()!.totalMinor).toBe(po.totalMinor);
  });

  it("keeps PO ids from different buyers separate (no collision or overwrite)", () => {
    const d = db();
    const { po } = make();
    receivePurchaseOrder(d, "did:key:z6MkA", payload(po), { myDid: me });
    receivePurchaseOrder(d, "did:key:z6MkB", payload(po), { myDid: me });
    expect(d.select().from(inboundPurchaseOrders).all()).toHaveLength(2);
    expect(d.select().from(inboundPurchaseOrderLines).all()).toHaveLength(2);
  });
});

describe("applyPoAcknowledgement", () => {
  it("is idempotent, and rejects unknown, wrong-sender and malformed acknowledgements", () => {
    const farm = makeHub("Farm");
    const supplier = "did:key:z6MkSupplier";
    const po = newPo(farm, supplier);
    dispatchPurchaseOrder(farm.db, po.id, { bus: { emit: () => {} }, fromHubDid: farm.did, vertical: "Farm" });

    const ack = { kind: "PurchaseOrderAck", poId: po.id };
    expect(applyPoAcknowledgement(farm.db, supplier, ack)).toEqual({ status: "acknowledged", changed: true });
    expect(applyPoAcknowledgement(farm.db, supplier, ack)).toEqual({ status: "acknowledged", changed: false });
    expect(() => applyPoAcknowledgement(farm.db, "did:key:z6MkEvil", ack)).toThrow(UnauthorizedAck);
    expect(() => applyPoAcknowledgement(farm.db, supplier, { kind: "PurchaseOrderAck", poId: randomUUID() })).toThrow(PoNotFound);
    expect(() => applyPoAcknowledgement(farm.db, supplier, { kind: "PurchaseOrderAck", poId: "x" })).toThrow(InvalidInboundPo);
    expect(() => applyPoAcknowledgement(farm.db, supplier, null)).toThrow(InvalidInboundPo);
  });

  it("refuses to acknowledge a draft PO", () => {
    const farm = makeHub("Farm");
    const supplier = "did:key:z6MkSupplier";
    const po = newPo(farm, supplier);
    expect(() => applyPoAcknowledgement(farm.db, supplier, { kind: "PurchaseOrderAck", poId: po.id })).toThrow(/cannot be acknowledged/);
    expect(status(farm, po.id)).toBe("draft");
  });
});

describe("createP2PHandler", () => {
  it("throws for an unknown message kind so the router reports it", () => {
    const d = createErpDb(":memory:");
    runMigrations(d);
    const h = createP2PHandler(d, { myDid: "did:key:z6MkMe", vertical: "Farm", bus: { emit: () => {} }, newId: randomUUID });
    expect(() => h({ transactionId: randomUUID(), fromHub: "did:key:z6MkX", vertical: "Farm", module: "P2P", payload: { kind: "Mystery" } }))
      .toThrow(/unknown P2P message kind/);
    expect(() => h({ transactionId: randomUUID(), fromHub: "did:key:z6MkX", vertical: "Farm", module: "P2P", payload: null }))
      .toThrow(/unknown P2P message kind/);
  });
});
