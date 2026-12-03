// TASK-ERP-051 — supply-chain tracking: sequence continuity, out-of-order queue, party-only queries,
// and signed events that any custodian can forward.
import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { createEventBus } from "@sapps/p2p-core-src/messaging/bus.js";
import { startSendSubscriber, receiveEnvelope } from "@sapps/p2p-core-src/messaging/dispatch.js";
import { initOutboundQueue } from "@sapps/p2p-core-src/messaging/outboundQueue.js";
import { validateB2BMessage } from "@sapps/p2p-core-src/messaging/schema.js";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { pendingCustodyEvents, shipmentEvents } from "../src/db/schema.js";
import { startB2BRouter } from "../src/shared/b2bHandler.js";
import type { B2BCommandBus } from "../src/procure-to-pay/service.js";
import { custodyEventSigningInput, type ShipmentEvent } from "../src/supply-chain/schemas.js";
import {
  dispatchShipment, reportShipmentEvent, receiveShipmentEvent, queryCustodyChain, createSupplyChainHandler,
  buildShipmentEventMessage, buildShipmentHistoryMessage, pendingCustodyCount, latestSequence,
  InvalidCustodyEvent, ConflictingCustodyEvent, PendingQueueFull, UnauthorizedCustodyQuery, ShipmentStateError,
  type CustodyEventEmitter,
} from "../src/supply-chain/tracking.js";
import { keyPairSigner } from "@sapps/p2p-core-src/identity/did.js";
import { makeIdentity, verify, type Identity } from "./helpers/custody.js";

const farm = makeIdentity();
const maker = makeIdentity();
const eve = makeIdentity();
const hauler = makeIdentity();
const FARM = farm.did, MAKER = maker.did, EVE = eve.did, HAULER = hauler.did;
const byDid = new Map<string, Identity>([farm, maker, eve, hauler].map((i) => [i.did, i]));

// Earlier than any real clock reading: the P2P validator rejects timestamps in the future.
const NOW = new Date("2026-12-01T10:00:00.000Z");

const freshDb = () => { const d = createErpDb(":memory:"); runMigrations(d); return d; };
const payload = (event: ShipmentEvent) => ({ kind: "ShipmentEvent", event });

/** A correctly signed event. Defaults model the farm shipping to the maker. */
function ev(shipmentId: string, seq: number, over: Partial<ShipmentEvent> = {}): ShipmentEvent {
  const unsigned = {
    id: randomUUID(), shipmentId, sequenceNumber: seq, transactionId: randomUUID(),
    fromHub: FARM, toHub: MAKER, eventKind: (seq === 1 ? "dispatched" : "in_transit") as ShipmentEvent["eventKind"],
    signedBy: "", occurredAt: "2026-12-01T09:00:00.000Z", ...over,
  };
  unsigned.signedBy = over.signedBy ?? `${unsigned.fromHub}#k`;
  const signer = byDid.get(unsigned.fromHub) ?? farm;
  return { ...unsigned, signature: signer.sign(custodyEventSigningInput(unsigned)) };
}

const recv = (db: ReturnType<typeof freshDb>, e: ShipmentEvent, extra: Record<string, unknown> = {}) =>
  receiveShipmentEvent(db, e.fromHub, payload(e), { myDid: MAKER, verify, now: NOW, ...extra });
const recvHistory = (db: ReturnType<typeof freshDb>, shipmentId: string, events: unknown[], sender = HAULER, me = MAKER) =>
  receiveShipmentEvent(db, sender, { kind: "ShipmentHistory", shipmentId, events }, { myDid: me, verify, now: NOW });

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
    const events = [ev(s, 1), ev(s, 2), ev(s, 3, { eventKind: "received", fromHub: MAKER, toHub: MAKER })];
    for (const x of events) expect(recv(db, x, { events: e.events }).outcome).toBe("appended");

    const chain = queryCustodyChain(db, s, MAKER);
    expect(chain.events.map((x) => x.sequenceNumber)).toEqual([1, 2, 3]);
    expect(chain.events).toEqual(events); // signatures are stored and returned intact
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
    expect(recv(db, e4, { events: e.events })).toMatchObject({ outcome: "queued", latestSeq: 2 });
    expect(pendingCustodyCount(db, s)).toBe(1);
    expect(queryCustodyChain(db, s, FARM).events).toHaveLength(2); // seq 4 is not applied
    expect(e.calls).toEqual([["CustodyEventPending", { shipmentId: s, sequenceNumber: 4 }]]);

    expect(recv(db, ev(s, 3), { events: e.events })).toMatchObject({ outcome: "appended", resolved: [4], rejected: [], latestSeq: 4 });
    expect(pendingCustodyCount(db, s)).toBe(0);
    const chain = queryCustodyChain(db, s, MAKER);
    expect(chain.events.map((x) => x.sequenceNumber)).toEqual([1, 2, 3, 4]);
    expect(chain.events[3]).toEqual(e4); // the queued event keeps its signature
    expect(e.calls.at(-1)).toEqual(["CustodyChainUpdated", { shipmentId: s, latestSeq: 4 }]);
  });

  it("resolves a run of queued events at once, whatever order they arrived in", () => {
    const db = freshDb();
    const s = randomUUID();
    for (const n of [5, 3, 4, 2]) recv(db, ev(s, n));
    expect(latestSequence(db, s)).toBe(0);
    expect(recv(db, ev(s, 1)).resolved).toEqual([2, 3, 4, 5]);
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
    recv(db, ev(randomUUID(), 3));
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
    expect(() => queryCustodyChain(db, s, EVE)).toThrow(UnauthorizedCustodyQuery);
    expect(() => queryCustodyChain(db, randomUUID(), EVE)).toThrow(UnauthorizedCustodyQuery);
  });

  it("does not include queued events", () => {
    const db = freshDb();
    const s = randomUUID();
    recv(db, ev(s, 1));
    recv(db, ev(s, 3));
    expect(queryCustodyChain(db, s, MAKER).events).toHaveLength(1);
  });
});

describe("signatures", () => {
  it("rejects an event edited after signing", () => {
    const db = freshDb();
    const e = ev(randomUUID(), 1);
    for (const edit of [{ location: "Elsewhere" }, { toHub: EVE }, { occurredAt: "2026-12-01T09:00:01.000Z" }, { eventKind: "exception" as const }]) {
      expect(() => recv(db, { ...e, ...edit } as ShipmentEvent)).toThrow(/signature does not verify|schema|dispatched/);
    }
    expect(db.select().from(shipmentEvents).all()).toHaveLength(0);
  });

  it("rejects an event signed with another Hub's key", () => {
    const db = freshDb();
    const s = randomUUID();
    const unsigned = { ...ev(s, 1) } as Partial<ShipmentEvent>;
    delete unsigned.signature;
    const forged = { ...unsigned, signature: eve.sign(custodyEventSigningInput(unsigned as Omit<ShipmentEvent, "signature">)) } as ShipmentEvent;
    expect(() => recv(db, forged)).toThrow(/signature does not verify/);
  });

  it("rejects signedBy naming a different Hub than fromHub, and a missing or empty signature", () => {
    const db = freshDb();
    const s = randomUUID();
    expect(() => recv(db, ev(s, 1, { signedBy: `${EVE}#k` }))).toThrow(/signedBy does not name/);
    const { signature: _drop, ...noSig } = ev(s, 1);
    expect(() => recv(db, noSig as ShipmentEvent)).toThrow(InvalidCustodyEvent);
    expect(() => recv(db, { ...ev(s, 1), signature: "" })).toThrow(InvalidCustodyEvent);
    expect(() => recv(db, { ...ev(s, 1), signature: "00".repeat(64) })).toThrow(/signature does not verify/);
  });

  it("accepts a correctly signed event whoever delivers it", () => {
    const db = freshDb();
    const e = ev(randomUUID(), 1);
    expect(receiveShipmentEvent(db, EVE, payload(e), { myDid: MAKER, verify, now: NOW }).outcome).toBe("appended");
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

  it("rolls back a first event that does not involve this Hub", () => {
    const db = freshDb();
    const s = randomUUID();
    expect(() => recv(db, ev(s, 1, { toHub: EVE }))).toThrow(/does not involve this Hub/);
    expect(db.select().from(shipmentEvents).all()).toHaveLength(0);
  });

  it("rejects a properly signed event from a Hub outside the chain", () => {
    const db = freshDb();
    const s = randomUUID();
    recv(db, ev(s, 1));
    expect(() => recv(db, ev(s, 2, { fromHub: EVE }))).toThrow(/reporter is not in the custody chain/);
    expect(latestSequence(db, s)).toBe(1);
  });

  it("drops a queued event from an unauthorised reporter when it is reached, and reopens the slot", () => {
    const db = freshDb();
    const s = randomUUID();
    recv(db, ev(s, 3, { fromHub: EVE })); // queued: chain unknown yet
    recv(db, ev(s, 1));
    const r = recv(db, ev(s, 2));
    expect(r).toMatchObject({ outcome: "appended", resolved: [], rejected: [3], latestSeq: 2 });
    expect(pendingCustodyCount(db, s)).toBe(0);
    expect(recv(db, ev(s, 3)).outcome).toBe("appended"); // a legitimate seq 3 still fits
    expect(latestSequence(db, s)).toBe(3);
  });

  it("limits the queue per shipment, per reporter and in total, and how far ahead a number may be", () => {
    const db = freshDb();
    const limits = { maxPendingPerShipment: 2, maxPendingPerReporter: 3, maxPendingTotal: 4, maxGap: 10 };
    const s = randomUUID();
    recv(db, ev(s, 3), { limits });
    recv(db, ev(s, 4), { limits });
    expect(() => recv(db, ev(s, 5), { limits })).toThrow(/shipment/);
    recv(db, ev(randomUUID(), 3), { limits }); // farm now has 3 queued
    expect(() => recv(db, ev(randomUUID(), 3), { limits })).toThrow(/reporter/);
    recv(db, ev(randomUUID(), 3, { fromHub: MAKER }), { limits }); // a different reporter; total is now 4
    expect(() => recv(db, ev(randomUUID(), 3, { fromHub: MAKER }), { limits })).toThrow(PendingQueueFull);
    expect(() => recv(db, ev(randomUUID(), 50), { limits })).toThrow(/too far ahead/);
  });

  it("rejects malformed payloads", () => {
    const db = freshDb();
    const s = randomUUID();
    const ctx = { myDid: MAKER, verify };
    for (const bad of [null, "x", { kind: "Other" }, { kind: "ShipmentEvent", event: { id: 1 } }, { kind: "ShipmentEvent" }]) {
      expect(() => receiveShipmentEvent(db, FARM, bad, ctx)).toThrow(InvalidCustodyEvent);
    }
    expect(() => recv(db, ev(s, 2, { eventKind: "dispatched" }))).toThrow(InvalidCustodyEvent);
  });
});

describe("forwarding earlier events (ShipmentHistory)", () => {
  // farm dispatches to the hauler; the hauler reports to the maker. The maker never heard from the farm.
  function haulerChain() {
    const s = randomUUID();
    const e1 = ev(s, 1, { toHub: HAULER });
    const e2 = ev(s, 2, { fromHub: HAULER, toHub: MAKER });
    return { s, e1, e2 };
  }

  it("a newly named custodian accepts the history, with the farm's own signature on event 1", () => {
    const { s, e1, e2 } = haulerChain();
    const db = freshDb();
    const r = recvHistory(db, s, [e1, e2]);
    expect(r.outcome).toBe("appended");
    expect(queryCustodyChain(db, s, MAKER).events).toEqual([e1, e2]);
    expect(queryCustodyChain(db, s, MAKER).events[0]!.fromHub).toBe(FARM); // reporter stays the farm, not the relayer
  });

  it("without the history the later event just waits in the queue", () => {
    const { s, e2 } = haulerChain();
    const db = freshDb();
    expect(recv(db, e2).outcome).toBe("queued");
    expect(queryCustodyChain.bind(null, db, s, MAKER)).toThrow(UnauthorizedCustodyQuery);
  });

  it("the history resolves an event that was queued ahead of it", () => {
    const { s, e1, e2 } = haulerChain();
    const e3 = ev(s, 3, { fromHub: MAKER, toHub: MAKER, eventKind: "received" });
    const db = freshDb();
    recv(db, e3); // queued
    const r = recvHistory(db, s, [e1, e2]);
    expect(r.resolved).toEqual([3]);
    expect(queryCustodyChain(db, s, MAKER).events.map((x) => x.sequenceNumber)).toEqual([1, 2, 3]);
  });

  it("a relayer cannot alter an earlier event: any edit breaks the original signature", () => {
    const { s, e1, e2 } = haulerChain();
    const db = freshDb();
    const doctored = { ...e1, toHub: MAKER }; // hauler pretends the farm shipped straight to the maker
    expect(() => recvHistory(db, s, [doctored, e2])).toThrow(/signature does not verify/);
    expect(db.select().from(shipmentEvents).all()).toHaveLength(0);
  });

  it("a relayer cannot invent an earlier event for a Hub that never signed it", () => {
    const { s, e2 } = haulerChain();
    const db = freshDb();
    const fake = ev(s, 1, { toHub: HAULER, fromHub: HAULER }); // signed by the hauler itself, pretending to dispatch
    const lie = { ...fake };
    expect(() => recvHistory(db, s, [lie, e2])).not.toThrow(); // valid: the hauler may dispatch its own shipment...
    const db2 = freshDb();
    // ...but a forged farm event is impossible: signing as FARM requires the farm's key.
    const forgedByHauler = { ...ev(s, 1, { toHub: HAULER }), signature: hauler.sign("anything") };
    expect(() => recvHistory(db2, s, [forgedByHauler, e2])).toThrow(/signature does not verify/);
  });

  it("is all-or-nothing, and keeps only shipments that involve this Hub", () => {
    const { s, e1 } = haulerChain();
    const db = freshDb();
    const notMine = ev(s, 2, { fromHub: HAULER, toHub: EVE }); // names eve, not the maker
    expect(() => recvHistory(db, s, [e1, notMine])).toThrow(/does not involve this Hub/);
    expect(db.select().from(shipmentEvents).all()).toHaveLength(0);
    const tampered = { ...ev(s, 2, { fromHub: HAULER, toHub: MAKER }), location: "x" };
    expect(() => recvHistory(db, s, [e1, tampered])).toThrow(InvalidCustodyEvent);
    expect(db.select().from(shipmentEvents).all()).toHaveLength(0);
  });

  it("is idempotent, and rejects empty, oversize and mixed-shipment histories", () => {
    const { s, e1, e2 } = haulerChain();
    const db = freshDb();
    recvHistory(db, s, [e1, e2]);
    expect(recvHistory(db, s, [e1, e2]).outcome).toBe("duplicate");
    expect(db.select().from(shipmentEvents).all()).toHaveLength(2);

    const db2 = freshDb();
    expect(() => recvHistory(db2, s, [])).toThrow(/empty/);
    expect(() => recvHistory(db2, s, [e1, ev(randomUUID(), 2, { fromHub: HAULER, toHub: MAKER })])).toThrow(/different shipment/);
    const many = Array.from({ length: 1_001 }, () => e1);
    expect(() => recvHistory(db2, s, many)).toThrow(/too long/);
    expect(() => receiveShipmentEvent(db2, HAULER, { kind: "ShipmentHistory", shipmentId: "x", events: [] }, { myDid: MAKER, verify })).toThrow(InvalidCustodyEvent);
  });

  it("applies a history given in any order", () => {
    const { s, e1, e2 } = haulerChain();
    const db = freshDb();
    recvHistory(db, s, [e2, e1]);
    expect(queryCustodyChain(db, s, MAKER).events.map((x) => x.sequenceNumber)).toEqual([1, 2]);
  });
});

describe("dispatchShipment / reportShipmentEvent (local)", () => {
  const mk = (who: Identity, db = freshDb()) => {
    const emit = vi.fn();
    return { db, emit, deps: { bus: { emit } as B2BCommandBus, myDid: who.did, vertical: "Farm" as const, sign: who.sign, newId: randomUUID, now: () => NOW } };
  };

  it("dispatch creates a signed event 1 and sends one valid SupplyChain message", () => {
    const f = mk(farm);
    const s = randomUUID();
    const event = dispatchShipment(f.db, s, { toHub: MAKER, location: "Farm gate" }, f.deps);

    expect(event).toMatchObject({ shipmentId: s, sequenceNumber: 1, eventKind: "dispatched", fromHub: FARM, toHub: MAKER, location: "Farm gate" });
    const { signature, ...unsigned } = event;
    expect(verify(FARM, custodyEventSigningInput(unsigned), signature)).toBe(true);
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
    const f = mk(farm);
    const s = randomUUID();
    expect(() => reportShipmentEvent(f.db, s, "in_transit", { toHub: MAKER }, f.deps)).toThrow(ShipmentStateError);
    dispatchShipment(f.db, s, { toHub: MAKER }, f.deps);
    expect(() => dispatchShipment(f.db, s, { toHub: MAKER }, f.deps)).toThrow(/already dispatched/);
    expect(() => reportShipmentEvent(f.db, s, "in_transit", { toHub: MAKER }, mk(eve, f.db).deps)).toThrow(/not in the custody chain/);
    expect(latestSequence(f.db, s)).toBe(1);
  });

  it("a report goes to existing parties as one event, and to a newly named Hub as the full history", () => {
    const h = mk(hauler);
    const s = randomUUID();
    receiveShipmentEvent(h.db, FARM, payload(ev(s, 1, { toHub: HAULER })), { myDid: HAULER, verify, now: NOW });

    const e2 = reportShipmentEvent(h.db, s, "in_transit", { toHub: MAKER }, h.deps);
    const sent = h.emit.mock.calls.map((c) => ({ to: c[1].toHubDID as string, payload: c[1].message.payload }));
    expect(sent.map((x) => x.to).sort()).toEqual([FARM, MAKER].sort());
    expect(sent.find((x) => x.to === FARM)!.payload).toEqual({ kind: "ShipmentEvent", event: e2 }); // farm already knows event 1
    const toMaker = sent.find((x) => x.to === MAKER)!.payload as { kind: string; events: ShipmentEvent[] };
    expect(toMaker.kind).toBe("ShipmentHistory");
    expect(toMaker.events.map((x) => x.sequenceNumber)).toEqual([1, 2]);
    expect(toMaker.events[0]!.fromHub).toBe(FARM); // event 1 forwarded unchanged, still the farm's signature
    for (const call of h.emit.mock.calls) expect(() => validateB2BMessage(call[1].message)).not.toThrow();
  });

  it("does not send to itself", () => {
    const f = mk(farm);
    const s = randomUUID();
    dispatchShipment(f.db, s, { toHub: MAKER }, f.deps);
    f.emit.mockClear();
    reportShipmentEvent(f.db, s, "in_transit", { toHub: FARM }, f.deps);
    expect(f.emit.mock.calls.map((c) => c[1].toHubDID)).toEqual([MAKER]);
  });

  it("rejects bad parameters and stores nothing", () => {
    const f = mk(farm);
    expect(() => dispatchShipment(f.db, randomUUID(), { toHub: "not-a-did" }, f.deps)).toThrow();
    expect(f.db.select().from(shipmentEvents).all()).toHaveLength(0);
    expect(f.emit).not.toHaveBeenCalled();
  });

  it("message builders are valid B2B messages", () => {
    const e = ev(randomUUID(), 1);
    const ctx = { fromHubDid: FARM, toHubDid: MAKER, vertical: "Farm" as const, now: NOW };
    expect(() => validateB2BMessage(buildShipmentEventMessage(e, ctx))).not.toThrow();
    expect(() => validateB2BMessage(buildShipmentHistoryMessage(e.shipmentId, [e], { ...ctx, transactionId: randomUUID() }))).not.toThrow();
  });
});

describe("end to end over the wire", () => {
  function hub(who: Identity) {
    const db = freshDb();
    const bus = createEventBus();
    const queue = new Database(":memory:");
    initOutboundQueue(queue);
    const outbox: Array<{ to: string; wire: string }> = [];
    startSendSubscriber({
      signer: keyPairSigner(who.key), db: queue, bus,
      transport: async (to, wire) => { outbox.push({ to, wire }); },
    });
    const errors: unknown[] = [];
    startB2BRouter(bus, { P2P: vi.fn(), O2C: vi.fn(), SupplyChain: createSupplyChainHandler(db, { myDid: who.did, verify }) }, { onError: (e) => errors.push(e) });
    const deps = { bus: bus as unknown as B2BCommandBus, myDid: who.did, vertical: "Farm" as const, sign: who.sign, newId: randomUUID };
    return { did: who.did, db, bus, outbox, errors, deps };
  }
  type Hub = ReturnType<typeof hub>;
  const tick = () => new Promise((r) => setTimeout(r, 10));
  /** Deliver every queued message addressed to `to`. */
  const deliver = async (from: Hub, to: Hub) => {
    const mine = from.outbox.filter((m) => m.to === to.did);
    from.outbox.splice(0, from.outbox.length, ...from.outbox.filter((m) => m.to !== to.did));
    for (const m of mine) receiveEnvelope(m.wire, { bus: to.bus, hubDid: to.did });
    await tick();
  };

  it("events delivered in reverse order still build the chain 1..3 on the other hub", async () => {
    const f = hub(farm);
    const m = hub(maker);
    const s = randomUUID();
    dispatchShipment(f.db, s, { toHub: m.did }, f.deps);
    reportShipmentEvent(f.db, s, "in_transit", { toHub: m.did, location: "N1" }, f.deps);
    reportShipmentEvent(f.db, s, "in_transit", { toHub: m.did, location: "N2" }, f.deps);
    await tick();
    expect(f.outbox).toHaveLength(3);

    for (const msg of [...f.outbox].reverse()) receiveEnvelope(msg.wire, { bus: m.bus, hubDid: m.did });
    await tick();

    expect(m.errors).toEqual([]);
    expect(pendingCustodyCount(m.db, s)).toBe(0);
    expect(queryCustodyChain(m.db, s, m.did)).toEqual(queryCustodyChain(f.db, s, f.did));
    expect(queryCustodyChain(m.db, s, m.did).events.map((e) => e.sequenceNumber)).toEqual([1, 2, 3]);
  });

  it("farm -> hauler -> maker: the maker receives the full signed history from the hauler", async () => {
    const f = hub(farm);
    const h = hub(hauler);
    const m = hub(maker);
    const s = randomUUID();

    dispatchShipment(f.db, s, { toHub: h.did }, f.deps);
    await tick();
    await deliver(f, h);

    reportShipmentEvent(h.db, s, "in_transit", { toHub: m.did, location: "Depot" }, h.deps);
    await tick();
    await deliver(h, f);
    await deliver(h, m);

    expect([f.errors, h.errors, m.errors]).toEqual([[], [], []]);
    const chain = queryCustodyChain(m.db, s, m.did);
    expect(chain.events.map((e) => [e.sequenceNumber, e.fromHub])).toEqual([[1, f.did], [2, h.did]]);
    expect(chain).toEqual(queryCustodyChain(f.db, s, f.did));
    expect(chain).toEqual(queryCustodyChain(h.db, s, h.did));

    // The maker confirms receipt; every party converges on the same three events.
    reportShipmentEvent(m.db, s, "received", { toHub: m.did }, m.deps);
    await tick();
    await deliver(m, f);
    await deliver(m, h);
    expect([f.errors, h.errors, m.errors]).toEqual([[], [], []]);
    for (const x of [f, h, m]) expect(queryCustodyChain(x.db, s, x.did).events.map((e) => e.eventKind)).toEqual(["dispatched", "in_transit", "received"]);
    expect(queryCustodyChain(f.db, s, f.did)).toEqual(queryCustodyChain(m.db, s, m.did));
  });

  it("a hub outside the chain cannot read it or inject an event", async () => {
    const f = hub(farm);
    const m = hub(maker);
    const e = hub(eve);
    const s = randomUUID();
    dispatchShipment(f.db, s, { toHub: m.did }, f.deps);
    await tick();
    await deliver(f, m);
    expect(() => queryCustodyChain(m.db, s, e.did)).toThrow(UnauthorizedCustodyQuery);

    const forged = ev(s, 2, { fromHub: EVE, toHub: MAKER, eventKind: "received" }); // genuinely signed by eve
    e.bus.emit("B2BSendRequested", {
      toHubDID: m.did,
      message: buildShipmentEventMessage(forged, { fromHubDid: e.did, toHubDid: m.did, vertical: "Farm", now: NOW }),
    });
    await tick();
    await deliver(e, m);

    expect(m.errors).toHaveLength(1);
    expect(String(m.errors[0])).toMatch(/reporter is not in the custody chain/);
    expect(queryCustodyChain(m.db, s, m.did).events).toHaveLength(1);
    expect(pendingCustodyCount(m.db, s)).toBe(0);
  });
});
