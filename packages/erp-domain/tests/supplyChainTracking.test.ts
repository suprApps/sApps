// TASK-ERP-051 — supply-chain tracking: sequence continuity, out-of-order queue, party-only queries
import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { createEventBus } from "@sapps/p2p-core-src/messaging/bus.js";
import { startSendSubscriber, receiveEnvelope } from "@sapps/p2p-core-src/messaging/dispatch.js";
import { initOutboundQueue } from "@sapps/p2p-core-src/messaging/outboundQueue.js";
import { validateB2BMessage } from "@sapps/p2p-core-src/messaging/schema.js";
import { generateKeyPair, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { pendingCustodyEvents, shipmentEvents } from "../src/db/schema.js";
import { startB2BRouter } from "../src/shared/b2bHandler.js";
import type { B2BCommandBus } from "../src/procure-to-pay/service.js";
import type { ShipmentEvent } from "../src/supply-chain/schemas.js";
import {
  dispatchShipment, reportShipmentEvent, receiveShipmentEvent, queryCustodyChain, createSupplyChainHandler, buildShipmentEventMessage,
  pendingCustodyCount, latestSequence, InvalidCustodyEvent, ConflictingCustodyEvent, PendingQueueFull,
  UnauthorizedCustodyQuery, ShipmentStateError, type CustodyEventEmitter,
} from "../src/supply-chain/tracking.js";

const FARM = publicKeyToDID(generateKeyPair().publicKey);
const MAKER = publicKeyToDID(generateKeyPair().publicKey);
const EVE = publicKeyToDID(generateKeyPair().publicKey);
// Earlier than any real clock reading: the P2P validator rejects timestamps in the future.
const NOW = new Date("2026-12-01T10:00:00.000Z");

const freshDb = () => { const d = createErpDb(":memory:"); runMigrations(d); return d; };
const payload = (event: ShipmentEvent) => ({ kind: "ShipmentEvent", event });

/** An event reported by `from` to `to`. Defaults model the farm shipping to the maker. */
function ev(shipmentId: string, seq: number, over: Partial<ShipmentEvent> = {}): ShipmentEvent {
  return {
    id: randomUUID(), shipmentId, sequenceNumber: seq, transactionId: randomUUID(),
    fromHub: FARM, toHub: MAKER, eventKind: seq === 1 ? "dispatched" : "in_transit",
    signedBy: `${FARM}#k`, occurredAt: "2026-12-03T09:00:00.000Z", ...over,
  };
}
const recv = (db: ReturnType<typeof freshDb>, e: ShipmentEvent, extra: Record<string, unknown> = {}) =>
  receiveShipmentEvent(db, e.fromHub, payload(e), { myDid: MAKER, now: NOW, ...extra });

const emitter = () => {
  const calls: Array<[string, unknown]> = [];
  const events: CustodyEventEmitter = { emit: ((name: string, p: unknown) => { calls.push([name, p]); }) as CustodyEventEmitter["emit"] };
  return { events, calls };
};

describe("receiveShipmentEvent: in order", () => {
  it("appends 1, 2, 3 and builds the correct chain", () => {
    const db = freshDb();
    const s = randomUUID();
    const e = emitter();
    const events = [ev(s, 1), ev(s, 2), ev(s, 3, { eventKind: "received", fromHub: MAKER, toHub: MAKER, signedBy: `${MAKER}#k` })];
    for (const x of events) expect(recv(db, x, { events: e.events }).outcome).toBe("appended");

    const chain = queryCustodyChain(db, s, MAKER);
    expect(chain.events.map((x) => x.sequenceNumber)).toEqual([1, 2, 3]);
    expect(chain.events.map((x) => x.id)).toEqual(events.map((x) => x.id));
    expect(latestSequence(db, s)).toBe(3);
    expect(pendingCustodyCount(db, s)).toBe(0);
    expect(e.calls.map(([n]) => n)).toEqual(["CustodyChainUpdated", "CustodyChainUpdated", "CustodyChainUpdated"]);
  });
});

describe("receiveShipmentEvent: out of order", () => {
  it("queues seq 4 behind a gap, then resolves it when seq 3 arrives", () => {
    const db = freshDb();
    const s = randomUUID();
    const e = emitter();
    recv(db, ev(s, 1));
    recv(db, ev(s, 2));

    const e4 = ev(s, 4);
    const queued = recv(db, e4, { events: e.events });
    expect(queued).toMatchObject({ outcome: "queued", latestSeq: 2 });
    expect(pendingCustodyCount(db, s)).toBe(1);
    expect(queryCustodyChain(db, s, FARM).events).toHaveLength(2); // seq 4 is not applied
    expect(e.calls).toEqual([["CustodyEventPending", { shipmentId: s, sequenceNumber: 4 }]]);

    const filled = recv(db, ev(s, 3), { events: e.events });
    expect(filled).toMatchObject({ outcome: "appended", resolved: [4], rejected: [], latestSeq: 4 });
    expect(pendingCustodyCount(db, s)).toBe(0);
    const chain = queryCustodyChain(db, s, MAKER);
    expect(chain.events.map((x) => x.sequenceNumber)).toEqual([1, 2, 3, 4]);
    expect(chain.events[3]!.id).toBe(e4.id);
    expect(e.calls.at(-1)).toEqual(["CustodyChainUpdated", { shipmentId: s, latestSeq: 4 }]);
  });

  it("resolves a run of queued events at once, whatever order they arrived in", () => {
    const db = freshDb();
    const s = randomUUID();
    recv(db, ev(s, 5));
    recv(db, ev(s, 3));
    recv(db, ev(s, 4));
    recv(db, ev(s, 2));
    expect(latestSequence(db, s)).toBe(0); // no seq 1 yet
    const r = recv(db, ev(s, 1));
    expect(r.resolved).toEqual([2, 3, 4, 5]);
    expect(queryCustodyChain(db, s, MAKER).events.map((x) => x.sequenceNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(pendingCustodyCount(db, s)).toBe(0);
  });

  it("stops resolving at the next gap", () => {
    const db = freshDb();
    const s = randomUUID();
    recv(db, ev(s, 1));
    recv(db, ev(s, 3));
    recv(db, ev(s, 5));
    expect(recv(db, ev(s, 2)).resolved).toEqual([3]);
    expect(pendingCustodyCount(db, s)).toBe(1);
    expect(latestSequence(db, s)).toBe(3);
  });

  it("never applies an out-of-order event to shipment_events", () => {
    const db = freshDb();
    const s = randomUUID();
    recv(db, ev(s, 3));
    expect(db.select().from(shipmentEvents).all()).toHaveLength(0);
    expect(db.select().from(pendingCustodyEvents).all()).toHaveLength(1);
  });
});

describe("queryCustodyChain", () => {
  it("returns the chain to parties and rejects everyone else", () => {
    const db = freshDb();
    const s = randomUUID();
    recv(db, ev(s, 1));
    recv(db, ev(s, 2));
    expect(queryCustodyChain(db, s, FARM).events).toHaveLength(2);
    expect(queryCustodyChain(db, s, MAKER).events).toHaveLength(2);
    expect(() => queryCustodyChain(db, s, EVE)).toThrow(UnauthorizedCustodyQuery);
  });

  it("gives an unknown shipment the same error, so existence is not revealed", () => {
    const db = freshDb();
    const s = randomUUID();
    recv(db, ev(s, 1));
    const known = (() => { try { queryCustodyChain(db, s, EVE); } catch (e) { return e as Error; } })()!;
    const unknown = (() => { try { queryCustodyChain(db, randomUUID(), EVE); } catch (e) { return e as Error; } })()!;
    expect(known).toBeInstanceOf(UnauthorizedCustodyQuery);
    expect(unknown).toBeInstanceOf(UnauthorizedCustodyQuery);
  });

  it("does not include queued events", () => {
    const db = freshDb();
    const s = randomUUID();
    recv(db, ev(s, 1));
    recv(db, ev(s, 3));
    expect(queryCustodyChain(db, s, MAKER).events).toHaveLength(1);
  });
});

describe("receiveShipmentEvent: safety", () => {
  it("is idempotent for a stored or a queued event", () => {
    const db = freshDb();
    const s = randomUUID();
    const e1 = ev(s, 1);
    const e3 = ev(s, 3);
    recv(db, e1);
    recv(db, e3);
    expect(recv(db, e1).outcome).toBe("duplicate");
    expect(recv(db, e3).outcome).toBe("duplicate");
    expect(db.select().from(shipmentEvents).all()).toHaveLength(1);
    expect(pendingCustodyCount(db, s)).toBe(1);
  });

  it("rejects a different event for a taken sequence number, stored or queued", () => {
    const db = freshDb();
    const s = randomUUID();
    recv(db, ev(s, 1));
    recv(db, ev(s, 3));
    expect(() => recv(db, ev(s, 1))).toThrow(ConflictingCustodyEvent);
    expect(() => recv(db, ev(s, 3))).toThrow(ConflictingCustodyEvent);
  });

  it("rejects a reused transaction id", () => {
    const db = freshDb();
    const s = randomUUID();
    const first = ev(s, 1);
    recv(db, first);
    expect(() => recv(db, ev(s, 2, { transactionId: first.transactionId }))).toThrow(ConflictingCustodyEvent);
  });

  it("rejects an event whose fromHub is not the authenticated sender", () => {
    const db = freshDb();
    const s = randomUUID();
    expect(() => receiveShipmentEvent(db, EVE, payload(ev(s, 1)), { myDid: MAKER })).toThrow(/not the sender/);
    expect(db.select().from(shipmentEvents).all()).toHaveLength(0);
  });

  it("rejects a first event not addressed to this Hub", () => {
    const db = freshDb();
    expect(() => recv(db, ev(randomUUID(), 1, { toHub: EVE }))).toThrow(/addressed to this Hub/);
  });

  it("rejects an appended event from a Hub outside the chain", () => {
    const db = freshDb();
    const s = randomUUID();
    recv(db, ev(s, 1));
    expect(() => recv(db, ev(s, 2, { fromHub: EVE, signedBy: `${EVE}#k` }))).toThrow(/not in the custody chain/);
    expect(latestSequence(db, s)).toBe(1);
  });

  it("drops a queued event from an unauthorised sender when it is reached, and reopens the slot", () => {
    const db = freshDb();
    const s = randomUUID();
    recv(db, ev(s, 3, { fromHub: EVE, signedBy: `${EVE}#k` })); // queued: chain unknown yet
    recv(db, ev(s, 1));
    const r = recv(db, ev(s, 2));
    expect(r).toMatchObject({ outcome: "appended", resolved: [], rejected: [3], latestSeq: 2 });
    expect(pendingCustodyCount(db, s)).toBe(0);

    expect(recv(db, ev(s, 3)).outcome).toBe("appended"); // a legitimate seq 3 still fits
    expect(latestSequence(db, s)).toBe(3);
  });

  it("limits the pending queue per shipment and per sender, and how far ahead a number may be", () => {
    const db = freshDb();
    const s = randomUUID();
    const limits = { maxPendingPerShipment: 2, maxPendingPerSender: 3, maxGap: 10 };
    recv(db, ev(s, 3), { limits });
    recv(db, ev(s, 4), { limits });
    expect(() => recv(db, ev(s, 5), { limits })).toThrow(PendingQueueFull);

    const other = randomUUID();
    recv(db, ev(other, 3), { limits }); // sender total is now 3
    expect(() => recv(db, ev(randomUUID(), 3), { limits })).toThrow(PendingQueueFull);

    expect(() => recv(db, ev(randomUUID(), 50), { limits })).toThrow(/too far ahead/);
  });

  it("rejects malformed payloads", () => {
    const db = freshDb();
    const s = randomUUID();
    for (const bad of [null, "x", { kind: "Other" }, { kind: "ShipmentEvent", event: { id: 1 } }, { kind: "ShipmentEvent" }]) {
      expect(() => receiveShipmentEvent(db, FARM, bad, { myDid: MAKER })).toThrow(InvalidCustodyEvent);
    }
    expect(() => receiveShipmentEvent(db, FARM, payload(ev(s, 2, { eventKind: "dispatched" })), { myDid: MAKER })).toThrow(InvalidCustodyEvent);
  });
});

describe("dispatchShipment / reportShipmentEvent (local)", () => {
  const mk = (myDid: string, db = freshDb()) => {
    const emit = vi.fn();
    return { db, emit, deps: { bus: { emit } as B2BCommandBus, myDid, vertical: "Farm" as const, newId: randomUUID, now: () => NOW } };
  };

  it("dispatch creates event 1 and sends one valid SupplyChain message to the next custodian", () => {
    const f = mk(FARM);
    const s = randomUUID();
    const event = dispatchShipment(f.db, s, { toHub: MAKER, location: "Farm gate" }, f.deps);

    expect(event).toMatchObject({ shipmentId: s, sequenceNumber: 1, eventKind: "dispatched", fromHub: FARM, toHub: MAKER, location: "Farm gate" });
    expect(queryCustodyChain(f.db, s, FARM).events).toEqual([event]);
    expect(f.emit).toHaveBeenCalledTimes(1);
    const [name, req] = f.emit.mock.calls[0]!;
    expect(name).toBe("B2BSendRequested");
    expect(req.toHubDID).toBe(MAKER);
    expect(req.message).toMatchObject({ module: "SupplyChain", fromHub: FARM, toHub: MAKER, transactionId: event.transactionId });
    expect(req.message.payload).toEqual({ kind: "ShipmentEvent", event });
    expect(() => validateB2BMessage(req.message)).not.toThrow();
  });

  it("refuses a second dispatch, and a report before dispatch or from outside the chain", () => {
    const f = mk(FARM);
    const s = randomUUID();
    expect(() => reportShipmentEvent(f.db, s, "in_transit", { toHub: MAKER }, f.deps)).toThrow(ShipmentStateError);
    dispatchShipment(f.db, s, { toHub: MAKER }, f.deps);
    expect(() => dispatchShipment(f.db, s, { toHub: MAKER }, f.deps)).toThrow(/already dispatched/);
    const eve = mk(EVE, f.db);
    expect(() => reportShipmentEvent(f.db, s, "in_transit", { toHub: MAKER }, eve.deps)).toThrow(/not in the custody chain/);
    expect(latestSequence(f.db, s)).toBe(1);
  });

  it("a report takes the next number and goes to every other party", () => {
    const f = mk(FARM);
    const s = randomUUID();
    dispatchShipment(f.db, s, { toHub: MAKER }, f.deps);
    f.emit.mockClear();
    const e2 = reportShipmentEvent(f.db, s, "in_transit", { toHub: MAKER }, f.deps);
    expect(e2.sequenceNumber).toBe(2);
    expect(f.emit.mock.calls.map((c) => c[1].toHubDID)).toEqual([MAKER]);

    const m = mk(MAKER, f.db); // same database stands in for the maker having the chain
    m.emit.mockClear();
    reportShipmentEvent(f.db, s, "received", { toHub: MAKER }, m.deps);
    expect(m.emit.mock.calls.map((c) => c[1].toHubDID)).toEqual([FARM]); // not to itself
  });

  it("rejects bad parameters and stores nothing", () => {
    const f = mk(FARM);
    expect(() => dispatchShipment(f.db, randomUUID(), { toHub: "not-a-did" }, f.deps)).toThrow();
    expect(f.db.select().from(shipmentEvents).all()).toHaveLength(0);
    expect(f.emit).not.toHaveBeenCalled();
  });
});

describe("end to end over the wire", () => {
  function hub() {
    const key = generateKeyPair();
    const did = publicKeyToDID(key.publicKey);
    const db = freshDb();
    const bus = createEventBus();
    const queue = new Database(":memory:");
    initOutboundQueue(queue);
    const outbox: Array<{ to: string; wire: string }> = [];
    startSendSubscriber({
      privateKey: key.privateKey, publicKey: key.publicKey, db: queue, bus,
      transport: async (to, wire) => { outbox.push({ to, wire }); },
    });
    const errors: unknown[] = [];
    startB2BRouter(bus, { P2P: vi.fn(), O2C: vi.fn(), SupplyChain: createSupplyChainHandler(db, { myDid: did }) }, { onError: (e) => errors.push(e) });
    return { did, db, bus, outbox, errors, deps: { bus: bus as unknown as B2BCommandBus, myDid: did, vertical: "Farm" as const, newId: randomUUID } };
  }
  const tick = () => new Promise((r) => setTimeout(r, 10));

  it("events delivered in reverse order still build the chain 1..3 on the other hub", async () => {
    const farm = hub();
    const maker = hub();
    const s = randomUUID();

    dispatchShipment(farm.db, s, { toHub: maker.did }, farm.deps);
    reportShipmentEvent(farm.db, s, "in_transit", { toHub: maker.did, location: "N1" }, farm.deps);
    reportShipmentEvent(farm.db, s, "in_transit", { toHub: maker.did, location: "N2" }, farm.deps);
    await tick();
    expect(farm.outbox).toHaveLength(3);

    for (const m of [...farm.outbox].reverse()) receiveEnvelope(m.wire, { bus: maker.bus });
    await tick();

    expect(maker.errors).toEqual([]);
    expect(pendingCustodyCount(maker.db, s)).toBe(0);
    const theirs = queryCustodyChain(maker.db, s, maker.did);
    expect(theirs).toEqual(queryCustodyChain(farm.db, s, farm.did)); // identical chains
    expect(theirs.events.map((e) => e.sequenceNumber)).toEqual([1, 2, 3]);
  });

  it("the maker reports receipt and the farm's chain follows", async () => {
    const farm = hub();
    const maker = hub();
    const s = randomUUID();
    dispatchShipment(farm.db, s, { toHub: maker.did }, farm.deps);
    await tick();
    receiveEnvelope(farm.outbox.shift()!.wire, { bus: maker.bus });
    await tick();

    reportShipmentEvent(maker.db, s, "received", { toHub: maker.did }, maker.deps);
    await tick();
    receiveEnvelope(maker.outbox.shift()!.wire, { bus: farm.bus });
    await tick();

    expect(farm.errors).toEqual([]);
    expect(queryCustodyChain(farm.db, s, farm.did).events.map((e) => e.eventKind)).toEqual(["dispatched", "received"]);
    expect(queryCustodyChain(farm.db, s, maker.did)).toEqual(queryCustodyChain(maker.db, s, maker.did));
  });

  it("a third hub cannot read the chain or inject an event", async () => {
    const farm = hub();
    const maker = hub();
    const eve = hub();
    const s = randomUUID();
    dispatchShipment(farm.db, s, { toHub: maker.did }, farm.deps);
    await tick();
    receiveEnvelope(farm.outbox.shift()!.wire, { bus: maker.bus });
    await tick();

    expect(() => queryCustodyChain(maker.db, s, eve.did)).toThrow(UnauthorizedCustodyQuery);

    // Eve is not in the chain. She sends the maker a real, validly signed event for this shipment.
    const forged: ShipmentEvent = {
      id: randomUUID(), shipmentId: s, sequenceNumber: 2, transactionId: randomUUID(), fromHub: eve.did, toHub: maker.did,
      eventKind: "received", signedBy: `${eve.did}#k`, occurredAt: NOW.toISOString(),
    };
    eve.bus.emit("B2BSendRequested", {
      toHubDID: maker.did,
      message: buildShipmentEventMessage(forged, { fromHubDid: eve.did, toHubDid: maker.did, vertical: "Farm", now: NOW }),
    });
    await tick();
    receiveEnvelope(eve.outbox.shift()!.wire, { bus: maker.bus });
    await tick();

    expect(maker.errors).toHaveLength(1);
    expect(String(maker.errors[0])).toMatch(/not in the custody chain/);
    expect(queryCustodyChain(maker.db, s, maker.did).events).toHaveLength(1);
    expect(pendingCustodyCount(maker.db, s)).toBe(0);
  });
});
