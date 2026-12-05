// TASK-ERP-061: cross-Hub round trips for Order-to-Cash and chain of custody. Each Hub has its own
// ERP database, key, bus and outbound queue; messages go through p2p-core's real sign, send, queue
// and receive path, and the receiving Hub's B2B router. The "network" only hands the signed wire
// string to the addressed Hub.
//
//   1. PO in, goods out: Farm orders from the Manufacturer, the Manufacturer sells and dispatches,
//      the Farm gets custody event 1 and reports `received`; both Hubs hold the same chain.
//   2. Three Hubs: a carrier in the middle is named, gets the history, hands over; all hold 3 events.
//   3. Forged, tampered and outside reports are refused; nothing changes.
//   4. The buyer is offline: the dispatch is queued, not lost, and arrives on reconnect.
import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createEventBus, type EventBus } from "@sapps/p2p-core-src/messaging/bus.js";
import { startSendSubscriber, startDrainLoop, receiveEnvelope, type DispatchContext } from "@sapps/p2p-core-src/messaging/dispatch.js";
import { initOutboundQueue, pendingCount } from "@sapps/p2p-core-src/messaging/outboundQueue.js";
import { keyPairSigner } from "@sapps/p2p-core-src/identity/did.js";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import {
  inboundPurchaseOrderLines, inventory, purchaseOrders, salesOrders, shipmentEvents, pendingCustodyEvents,
} from "../src/db/schema.js";
import { startB2BRouter } from "../src/shared/b2bHandler.js";
import { createPO } from "../src/procure-to-pay/rules.js";
import { savePurchaseOrder, dispatchPurchaseOrder } from "../src/procure-to-pay/service.js";
import { createP2PHandler } from "../src/procure-to-pay/inbound.js";
import { createSalesOrder } from "../src/order-to-cash/rules.js";
import { saveSalesOrder, confirmOrder, dispatchOrder } from "../src/order-to-cash/service.js";
import {
  createSupplyChainHandler, dispatchShipment, reportShipmentEvent, queryCustodyChain, buildShipmentEventMessage,
  InvalidCustodyEvent, ShipmentStateError, type LocalDeps,
} from "../src/supply-chain/tracking.js";
import { custodyEventSigningInput, type ShipmentEvent } from "../src/supply-chain/schemas.js";
import { makeIdentity, verify } from "./helpers/custody.js";

type Vertical = "Farm" | "Manufacturer" | "Reseller";
type Network = Map<string, Hub>;
type Hub = ReturnType<typeof makeHub>;

const T0 = new Date("2026-12-01T08:00:00.000Z");

function makeHub(network: Network, vertical: Vertical) {
  const id = makeIdentity();
  const db = createErpDb(":memory:");
  runMigrations(db);
  const bus: EventBus = createEventBus();
  const queue = new Database(":memory:");
  initOutboundQueue(queue);
  const errors: unknown[] = [];
  bus.on("BusError", (e: { error: unknown }) => errors.push(e.error));
  const ctx: DispatchContext = {
    signer: keyPairSigner(id.key), db: queue, bus,
    transport: async (to, wire) => {
      const peer = network.get(to);
      if (!peer) throw new Error("peer unreachable");
      receiveEnvelope(wire, { bus: peer.bus, hubDid: peer.did });
    },
  };
  startSendSubscriber(ctx);
  startDrainLoop(ctx);
  startB2BRouter(
    bus,
    {
      P2P: createP2PHandler(db, { myDid: id.did, vertical, bus, newId: randomUUID }),
      O2C: vi.fn(),
      SupplyChain: createSupplyChainHandler(db, { myDid: id.did, verify }),
    },
    { onError: (e) => errors.push(e) }
  );
  const custody: LocalDeps = { bus, myDid: id.did, vertical, sign: id.sign, newId: randomUUID };
  const hub = { ...id, db, bus, queue, errors, vertical, custody };
  network.set(id.did, hub);
  return hub;
}

const settle = () => new Promise((r) => setTimeout(r, 25));
const chainOf = (hub: Hub, shipmentId: string, asked = hub.did) => queryCustodyChain(hub.db, shipmentId, asked).events;
const kinds = (events: ShipmentEvent[]) => events.map((e) => `${e.sequenceNumber}:${e.eventKind}`);

/** The Farm orders from the Manufacturer; the Manufacturer turns the stored PO into a sales order and ships it. */
async function orderAndShip(farm: Hub, maker: Hub) {
  const po = createPO({
    id: randomUUID(), hubId: "farm", supplierDid: maker.did, currency: "ZAR", now: T0,
    lines: [
      { id: randomUUID(), sku: "TRACTOR-PART", description: "Gearbox", quantity: 2, unitPriceMinor: 450_000 },
      { id: randomUUID(), sku: "BOLT", description: "Bolt", quantity: 50, unitPriceMinor: 20 },
    ],
  });
  savePurchaseOrder(farm.db, po);
  dispatchPurchaseOrder(farm.db, po.id, { bus: farm.bus, fromHubDid: farm.did, vertical: "Farm" });
  await settle();

  // The Manufacturer sells what the Farm asked for, from its own stock.
  const inbound = maker.db.select().from(inboundPurchaseOrderLines).all();
  for (const l of inbound) {
    maker.db.insert(inventory).values({ id: `inv-${l.sku}`, hubId: "maker", sku: l.sku, description: l.description, qtyOnHand: 100, unit: "ea", updatedAt: "x" }).run();
  }
  const order = createSalesOrder({
    id: randomUUID(), hubId: "maker", customerRef: `PO ${po.id.slice(0, 8)}`, customerDid: farm.did, currency: "ZAR", now: T0,
    lines: inbound.map((l) => ({ id: randomUUID(), sku: l.sku, description: l.description, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor })),
  });
  saveSalesOrder(maker.db, order);
  confirmOrder(maker.db, order.id, { vertical: "Manufacturer", now: T0 });
  const dispatched = dispatchOrder(
    maker.db, order.id,
    { dispatchedBy: maker.did, lines: order.lines.map((l) => ({ orderLineId: l.id, quantity: l.quantity })) },
    { newId: randomUUID, shipping: maker.custody }
  );
  await settle();
  return { po, order, shipmentId: dispatched.record.shipmentId!, dispatched };
}

describe("cross-Hub O2C round trip: PO in, goods out, received", () => {
  it("the Farm gets the signed dispatch, reports received, and both Hubs hold the same chain", async () => {
    const network: Network = new Map();
    const farm = makeHub(network, "Farm");
    const maker = makeHub(network, "Manufacturer");
    const { po, order, shipmentId, dispatched } = await orderAndShip(farm, maker);

    expect(farm.db.select().from(purchaseOrders).where(eq(purchaseOrders.id, po.id)).get()!.status).toBe("acknowledged");
    expect(dispatched.orderStatus).toBe("dispatched");

    // Event 1 reached the Farm, signed by the Manufacturer, addressed to the Farm.
    const atFarm = chainOf(farm, shipmentId);
    expect(kinds(atFarm)).toEqual(["1:dispatched"]);
    expect(atFarm[0]).toMatchObject({ fromHub: maker.did, toHub: farm.did });
    const { signature, ...unsigned } = atFarm[0]!;
    expect(verify(maker.did, custodyEventSigningInput(unsigned), signature)).toBe(true);

    // The Farm takes the goods in and says so.
    reportShipmentEvent(farm.db, shipmentId, "received", { toHub: farm.did, location: "Farm store" }, farm.custody);
    await settle();

    expect(kinds(chainOf(farm, shipmentId))).toEqual(["1:dispatched", "2:received"]);
    expect(chainOf(maker, shipmentId)).toEqual(chainOf(farm, shipmentId));
    expect(chainOf(maker, shipmentId)[1]).toMatchObject({ fromHub: farm.did, location: "Farm store" });
    expect(maker.db.select().from(salesOrders).where(eq(salesOrders.id, order.id)).get()!.status).toBe("dispatched");
    expect(farm.errors).toEqual([]);
    expect(maker.errors).toEqual([]);
  });

  it("each Hub keeps its own records: only the shared chain is on both sides", async () => {
    const network: Network = new Map();
    const farm = makeHub(network, "Farm");
    const maker = makeHub(network, "Manufacturer");
    const { shipmentId } = await orderAndShip(farm, maker);

    expect(farm.db).not.toBe(maker.db);
    expect(farm.db.select().from(salesOrders).all()).toHaveLength(0); // the sale is the Manufacturer's
    expect(farm.db.select().from(inventory).all()).toHaveLength(0); // so is its stock
    expect(maker.db.select().from(purchaseOrders).all()).toHaveLength(0); // the PO is the Farm's
    expect(farm.db.select().from(shipmentEvents).all().map((e) => e.shipmentId)).toEqual([shipmentId]);
  });
});

describe("cross-Hub custody round trip: three Hubs", () => {
  it("a carrier is named, gets the history, hands over; every Hub ends with the same 3 events", async () => {
    const network: Network = new Map();
    const maker = makeHub(network, "Manufacturer");
    const carrier = makeHub(network, "Reseller");
    const farm = makeHub(network, "Farm");
    const shipmentId = randomUUID();

    dispatchShipment(maker.db, shipmentId, { toHub: carrier.did, location: "Factory" }, maker.custody);
    await settle();
    expect(kinds(chainOf(carrier, shipmentId))).toEqual(["1:dispatched"]);
    expect(() => chainOf(farm, shipmentId)).toThrow(); // not a party yet: nothing there

    // The carrier names the Farm as next: the Farm gets the whole chain, each event signed by its reporter.
    reportShipmentEvent(carrier.db, shipmentId, "in_transit", { toHub: farm.did, location: "N1 depot" }, carrier.custody);
    await settle();
    expect(kinds(chainOf(farm, shipmentId))).toEqual(["1:dispatched", "2:in_transit"]);
    expect(kinds(chainOf(maker, shipmentId))).toEqual(["1:dispatched", "2:in_transit"]);

    reportShipmentEvent(farm.db, shipmentId, "received", { toHub: farm.did, location: "Farm store" }, farm.custody);
    await settle();

    const final = chainOf(farm, shipmentId);
    expect(kinds(final)).toEqual(["1:dispatched", "2:in_transit", "3:received"]);
    expect(chainOf(maker, shipmentId)).toEqual(final);
    expect(chainOf(carrier, shipmentId)).toEqual(final);
    expect(final.map((e) => e.fromHub)).toEqual([maker.did, carrier.did, farm.did]);
    for (const hub of [maker, carrier, farm]) expect(hub.errors).toEqual([]);
  });
});

describe("cross-Hub custody: what is refused", () => {
  async function shipped() {
    const network: Network = new Map();
    const maker = makeHub(network, "Manufacturer");
    const farm = makeHub(network, "Farm");
    const mallory = makeHub(network, "Reseller");
    const shipmentId = randomUUID();
    dispatchShipment(maker.db, shipmentId, { toHub: farm.did }, maker.custody);
    await settle();
    return { maker, farm, mallory, shipmentId };
  }
  const sendAs = (from: Hub, to: Hub, event: ShipmentEvent) =>
    from.bus.emit("B2BSendRequested", {
      toHubDID: to.did,
      message: buildShipmentEventMessage(event, { fromHubDid: from.did, toHubDid: to.did, vertical: from.vertical, now: new Date() }),
    });

  it("an event claiming another Hub, with the wrong key, is refused; the chain does not change", async () => {
    const { maker, farm, mallory, shipmentId } = await shipped();
    const unsigned = {
      id: randomUUID(), shipmentId, sequenceNumber: 2, transactionId: randomUUID(), fromHub: farm.did, toHub: farm.did,
      eventKind: "received" as const, signedBy: `${farm.did}#${farm.did.slice("did:key:".length)}`, occurredAt: new Date().toISOString(),
    };
    sendAs(mallory, maker, { ...unsigned, signature: mallory.sign(custodyEventSigningInput(unsigned)) });
    await settle();
    expect(kinds(chainOf(maker, shipmentId))).toEqual(["1:dispatched"]);
    expect(maker.errors[0]).toBeInstanceOf(InvalidCustodyEvent);
  });

  it("a genuine event changed on the way is refused", async () => {
    const { maker, farm, mallory, shipmentId } = await shipped();
    const genuine = chainOf(farm, shipmentId)[0]!;
    sendAs(mallory, farm, { ...genuine, id: randomUUID(), transactionId: randomUUID(), sequenceNumber: 2, location: "Somewhere else" });
    await settle();
    expect(kinds(chainOf(farm, shipmentId))).toEqual(["1:dispatched"]);
    expect(farm.errors[0]).toBeInstanceOf(InvalidCustodyEvent);
    expect(maker.errors).toEqual([]);
  });

  it("a Hub outside the chain cannot add to it, locally or over the network", async () => {
    const { maker, mallory, shipmentId } = await shipped();
    expect(() => reportShipmentEvent(mallory.db, shipmentId, "received", { toHub: mallory.did }, mallory.custody)).toThrow(ShipmentStateError);

    const unsigned = {
      id: randomUUID(), shipmentId, sequenceNumber: 2, transactionId: randomUUID(), fromHub: mallory.did, toHub: mallory.did,
      eventKind: "received" as const, signedBy: `${mallory.did}#${mallory.did.slice("did:key:".length)}`, occurredAt: new Date().toISOString(),
    };
    sendAs(mallory, maker, { ...unsigned, signature: mallory.sign(custodyEventSigningInput(unsigned)) });
    await settle();
    expect(kinds(chainOf(maker, shipmentId))).toEqual(["1:dispatched"]);
    expect(maker.db.select().from(pendingCustodyEvents).all()).toHaveLength(0);
    expect(String((maker.errors[0] as Error).message)).toMatch(/not in the custody chain/);
  });
});

describe("cross-Hub custody: the buyer is offline", () => {
  it("the dispatch waits in the outbound queue, and arrives when the buyer is back", async () => {
    const network: Network = new Map();
    const farm = makeHub(network, "Farm");
    const maker = makeHub(network, "Manufacturer");
    const shipmentId = randomUUID();
    network.delete(farm.did);

    dispatchShipment(maker.db, shipmentId, { toHub: farm.did }, maker.custody);
    await settle();
    expect(kinds(chainOf(maker, shipmentId))).toEqual(["1:dispatched"]); // stored locally, not rolled back
    expect(pendingCount(maker.queue)).toBe(1); // queued, not lost
    expect(farm.db.select().from(shipmentEvents).all()).toHaveLength(0);
    expect(maker.errors).toEqual([]);

    network.set(farm.did, farm);
    maker.bus.emit("PeerReconnected", { peerId: farm.did });
    await settle();
    expect(pendingCount(maker.queue)).toBe(0);
    expect(chainOf(farm, shipmentId)).toEqual(chainOf(maker, shipmentId));
    expect(farm.errors).toEqual([]);
  });
});
