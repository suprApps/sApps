// A disputed invoice line reaches the supplier Hub: buyer keeps its figures -> signed InvoiceDispute
// -> supplier stores it for the PO that buyer sent. Two Hubs, two databases, real signing and checks.
import { describe, it, expect, vi } from "vitest";
import fc from "fast-check";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { createEventBus, type EventBus } from "@sapps/p2p-core-src/messaging/bus.js";
import { startSendSubscriber, startDrainLoop, receiveEnvelope } from "@sapps/p2p-core-src/messaging/dispatch.js";
import { initOutboundQueue, pendingCount } from "@sapps/p2p-core-src/messaging/outboundQueue.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { inboundInvoiceDisputes, inventory, matchExceptions } from "../src/db/schema.js";
import { startB2BRouter } from "../src/shared/b2bHandler.js";
import { createPO, STRICT_TOLERANCE } from "../src/procure-to-pay/rules.js";
import { lineTotalMinor } from "../src/procure-to-pay/schemas.js";
import { savePurchaseOrder, dispatchPurchaseOrder, receiveGoods, recordInvoice, disputeMatchException, resolveMatchException } from "../src/procure-to-pay/service.js";
import { createP2PHandler } from "../src/procure-to-pay/inbound.js";
import {
  receiveInvoiceDispute, listInboundDisputes, disputePayloadFor, InvalidInvoiceDispute, ConflictingInvoiceDispute, type InvoiceDispute,
} from "../src/procure-to-pay/disputes.js";

type Network = Map<string, Hub>;
type Hub = ReturnType<typeof makeHub>;

function makeHub(network: Network, vertical: "Farm" | "Manufacturer" | "Reseller") {
  const key = generateKeyPair();
  const did = publicKeyToDID(key.publicKey);
  const db = createErpDb(":memory:");
  runMigrations(db);
  const bus: EventBus = createEventBus();
  const queue = new Database(":memory:");
  initOutboundQueue(queue);
  const errors: unknown[] = [];
  const ctx = {
    signer: keyPairSigner(key), db: queue, bus,
    transport: async (to: string, wire: string) => {
      const peer = network.get(to);
      if (!peer) throw new Error("peer unreachable");
      receiveEnvelope(wire, { bus: peer.bus, hubDid: peer.did });
    },
  };
  startSendSubscriber(ctx);
  startDrainLoop(ctx);
  startB2BRouter(bus, { P2P: createP2PHandler(db, { myDid: did, vertical, bus, newId: randomUUID }), O2C: vi.fn(), SupplyChain: vi.fn() }, { onError: (e) => errors.push(e) });
  const hub = { did, db, bus, queue, errors, vertical, notify: { bus, fromHubDid: did, vertical, newId: randomUUID } };
  network.set(did, hub);
  return hub;
}

const settle = () => new Promise((r) => setTimeout(r, 25));
const NOW = new Date("2026-12-01T10:00:00.000Z");

/** Farm orders 10 SEED at R25 from the maker, receives them, and the maker invoices R26: one open exception. */
async function disputedSetup() {
  const network: Network = new Map();
  const farm = makeHub(network, "Farm");
  const maker = makeHub(network, "Manufacturer");
  farm.db.insert(inventory).values({ id: "inv-SEED", hubId: "farm", sku: "SEED", description: "Seed", unit: "ea", updatedAt: "x" }).run();
  const line = randomUUID();
  const po = createPO({ id: randomUUID(), hubId: "farm", supplierDid: maker.did, currency: "ZAR", now: NOW, lines: [{ id: line, sku: "SEED", description: "Seed", quantity: 10, unitPriceMinor: 2_500 }] });
  savePurchaseOrder(farm.db, po);
  dispatchPurchaseOrder(farm.db, po.id, { bus: farm.bus, fromHubDid: farm.did, vertical: "Farm" });
  await settle();
  receiveGoods(farm.db, { id: randomUUID(), poId: po.id, receivedBy: farm.did, receivedAt: "2026-12-05T08:00:00.000Z", lines: [{ id: randomUUID(), poLineId: line, received: 10 }] }, { newId: randomUUID, now: NOW });
  recordInvoice(farm.db, {
    id: randomUUID(), poId: po.id, supplierDid: maker.did, invoiceNumber: "INV-7", currency: "ZAR", totalMinor: lineTotalMinor(10, 2_600),
    issuedAt: "2026-12-06T00:00:00.000Z", createdAt: "2026-12-06T00:00:00.000Z", lines: [{ id: randomUUID(), poLineId: line, quantity: 10, unitPriceMinor: 2_600 }],
  }, { tolerance: STRICT_TOLERANCE, newId: randomUUID, now: NOW });
  const exceptionId = farm.db.select().from(matchExceptions).get()!.id;
  return { network, farm, maker, po, exceptionId };
}

describe("cross-Hub invoice dispute", () => {
  it("the supplier gets the disputed line with the three figures, for the PO the buyer sent", async () => {
    const { farm, maker, po, exceptionId } = await disputedSetup();
    const NOW2 = new Date("2026-12-07T09:00:00.000Z");
    expect(disputeMatchException(farm.db, exceptionId, { now: NOW2, notify: farm.notify })).toMatchObject({ exceptionId, poId: po.id });
    await settle();

    expect(listInboundDisputes(maker.db)).toEqual([expect.objectContaining({
      disputeId: exceptionId, buyerDid: farm.did, poId: po.id, invoiceNumber: "INV-7", sku: "SEED", field: "price",
      poValue: 2_500, grnValue: 2_500, invoiceValue: 2_600, disputedAt: NOW2.toISOString(),
    })]);
    expect(farm.errors).toEqual([]);
    expect(maker.errors).toEqual([]);
    expect(farm.db.select().from(inboundInvoiceDisputes).all()).toHaveLength(0); // only the supplier keeps it
  });

  it("an accepted invoice sends nothing; a dispute without notify sends nothing", async () => {
    const a = await disputedSetup();
    resolveMatchException(a.farm.db, a.exceptionId, { now: NOW });
    expect(disputePayloadFor(a.farm.db, a.exceptionId)).toBeNull();
    const b = await disputedSetup();
    disputeMatchException(b.farm.db, b.exceptionId, { now: NOW });
    await settle();
    expect(listInboundDisputes(a.maker.db)).toEqual([]);
    expect(listInboundDisputes(b.maker.db)).toEqual([]);
  });

  it("the supplier is offline: the dispute waits in the queue and arrives on reconnect", async () => {
    const { network, farm, maker, exceptionId } = await disputedSetup();
    network.delete(maker.did);
    disputeMatchException(farm.db, exceptionId, { now: NOW, notify: farm.notify });
    await settle();
    expect(pendingCount(farm.queue)).toBe(1);
    network.set(maker.did, maker);
    farm.bus.emit("PeerReconnected", { peerId: maker.did });
    await settle();
    expect(pendingCount(farm.queue)).toBe(0);
    expect(listInboundDisputes(maker.db).map((d) => d.disputeId)).toEqual([exceptionId]);
  });
});

describe("receiveInvoiceDispute (supplier side)", () => {
  async function stored() {
    const { farm, maker, po, exceptionId } = await disputedSetup();
    disputeMatchException(farm.db, exceptionId, { now: NOW });
    const payload = disputePayloadFor(farm.db, exceptionId)!.payload;
    return { farm, maker, po, payload };
  }

  it("is idempotent; the same id with other figures is refused and the first copy stays", async () => {
    const { farm, maker, payload } = await stored();
    expect(receiveInvoiceDispute(maker.db, farm.did, payload, { myDid: maker.did }).duplicate).toBe(false);
    expect(receiveInvoiceDispute(maker.db, farm.did, payload, { myDid: maker.did }).duplicate).toBe(true);
    expect(() => receiveInvoiceDispute(maker.db, farm.did, { ...payload, invoiceValue: 1 }, { myDid: maker.did })).toThrow(ConflictingInvoiceDispute);
    expect(listInboundDisputes(maker.db).map((d) => d.invoiceValue)).toEqual([2_600]);
  });

  it("refuses a dispute from a Hub that never sent this PO, from itself, or for an unknown PO", async () => {
    const { farm, maker, payload } = await stored();
    const stranger = publicKeyToDID(generateKeyPair().publicKey);
    expect(() => receiveInvoiceDispute(maker.db, stranger, payload, { myDid: maker.did })).toThrow(/no PO with this id came from this buyer/);
    expect(() => receiveInvoiceDispute(maker.db, maker.did, payload, { myDid: maker.did })).toThrow(/its own invoice/);
    expect(() => receiveInvoiceDispute(maker.db, farm.did, { ...payload, poId: randomUUID() }, { myDid: maker.did })).toThrow(InvalidInvoiceDispute);
    expect(listInboundDisputes(maker.db)).toEqual([]);
  });

  it("fuzz: any malformed payload is InvalidInvoiceDispute and stores nothing", async () => {
    const { farm, maker, payload } = await stored();
    const bad = fc.oneof(
      fc.anything(),
      fc.record({ ...Object.fromEntries(Object.keys(payload).map((k) => [k, fc.anything()])) }),
      fc.constantFrom<Partial<Record<keyof InvoiceDispute, unknown>>>(
        { field: "colour" }, { poValue: Number.NaN }, { invoiceValue: Number.POSITIVE_INFINITY }, { disputeId: "x" },
        { invoiceNumber: "" }, { sku: "a".repeat(101) }, { disputedAt: "yesterday" }, { kind: "PurchaseOrder" },
      ).map((over) => ({ ...payload, ...over })),
      fc.constant({ ...payload, extra: 1 }),
    );
    fc.assert(fc.property(bad, (p) => {
      try {
        receiveInvoiceDispute(maker.db, farm.did, p, { myDid: maker.did });
        return false; // nothing malformed may be accepted
      } catch (e) {
        return e instanceof InvalidInvoiceDispute;
      }
    }), { numRuns: 300 });
    expect(listInboundDisputes(maker.db)).toEqual([]);
  });
});
