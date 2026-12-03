// TASK-ERP-050 — supply-chain schemas, tables, append-only triggers
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { pendingCustodyEvents, shipmentEvents } from "../src/db/schema.js";
import {
  ShipmentEventSchema, CustodyChainSchema, custodyParties, SHIPMENT_EVENT_KINDS, type ShipmentEvent,
} from "../src/supply-chain/schemas.js";

const RUNS = { numRuns: 500 };
const FARM = "did:key:z6MkFarm";
const MAKER = "did:key:z6MkMaker";
const SHIP = randomUUID();

const ev = (seq: number, over: Partial<ShipmentEvent> = {}): ShipmentEvent => ({
  id: randomUUID(), shipmentId: SHIP, sequenceNumber: seq, transactionId: randomUUID(),
  fromHub: FARM, toHub: MAKER, eventKind: seq === 1 ? "dispatched" : "in_transit",
  signedBy: `${FARM}#key`, signature: "ab".repeat(64), occurredAt: "2026-12-03T10:00:00.000Z", ...over,
});

const row = (e: ShipmentEvent) => ({
  id: e.id, shipmentId: e.shipmentId, sequenceNumber: e.sequenceNumber, transactionId: e.transactionId,
  fromHub: e.fromHub, toHub: e.toHub, eventKind: e.eventKind, location: e.location ?? null,
  signedBy: e.signedBy, signature: e.signature, occurredAt: e.occurredAt, createdAt: "2026-12-03T10:00:01.000Z",
});

describe("ShipmentEventSchema", () => {
  it("accepts a valid event and rejects bad fields", () => {
    const e = ev(1, { location: "Farm gate" });
    expect(ShipmentEventSchema.parse(e)).toEqual(e);
    expect(ShipmentEventSchema.safeParse(ev(2, { sequenceNumber: 0 })).success).toBe(false);
    expect(ShipmentEventSchema.safeParse(ev(2, { sequenceNumber: 1.5 })).success).toBe(false);
    expect(ShipmentEventSchema.safeParse(ev(2, { eventKind: "lost" as never })).success).toBe(false);
    expect(ShipmentEventSchema.safeParse(ev(2, { fromHub: "farm" })).success).toBe(false);
    expect(ShipmentEventSchema.safeParse(ev(2, { shipmentId: "x" })).success).toBe(false);
    expect(ShipmentEventSchema.safeParse(ev(2, { location: "" })).success).toBe(false);
    expect(ShipmentEventSchema.safeParse(ev(2, { signature: "" })).success).toBe(false);
    const { signature: _s, ...unsigned } = ev(2);
    expect(ShipmentEventSchema.safeParse(unsigned).success).toBe(false);
  });

  it("event 1 must be dispatched, and dispatched only as event 1", () => {
    expect(ShipmentEventSchema.safeParse(ev(1, { eventKind: "in_transit" })).success).toBe(false);
    expect(ShipmentEventSchema.safeParse(ev(3, { eventKind: "dispatched" })).success).toBe(false);
    expect(ShipmentEventSchema.safeParse(ev(3, { eventKind: "exception" })).success).toBe(true);
  });
});

describe("CustodyChainSchema", () => {
  const chain = (events: ShipmentEvent[], shipmentId = SHIP) => ({ shipmentId, events });

  it("accepts a contiguous chain starting at 1", () => {
    const c = chain([ev(1), ev(2), ev(3, { eventKind: "received" })]);
    expect(CustodyChainSchema.parse(c)).toEqual(c);
  });

  it("rejects an empty chain, a gap, a wrong start, wrong order and a foreign shipment", () => {
    expect(CustodyChainSchema.safeParse(chain([])).success).toBe(false);
    expect(CustodyChainSchema.safeParse(chain([ev(1), ev(3)])).success).toBe(false);
    expect(CustodyChainSchema.safeParse(chain([ev(2)])).success).toBe(false);
    expect(CustodyChainSchema.safeParse(chain([ev(2), ev(1)])).success).toBe(false);
    expect(CustodyChainSchema.safeParse(chain([ev(1), ev(2, { shipmentId: randomUUID() })])).success).toBe(false);
  });

  it("rejects duplicate event ids and duplicate transaction ids", () => {
    const first = ev(1);
    expect(CustodyChainSchema.safeParse(chain([first, ev(2, { id: first.id })])).success).toBe(false);
    expect(CustodyChainSchema.safeParse(chain([first, ev(2, { transactionId: first.transactionId })])).success).toBe(false);
  });

  it("custodyParties lists every hub in the chain once", () => {
    const third = "did:key:z6MkHaulier";
    const c = CustodyChainSchema.parse(chain([ev(1), ev(2, { fromHub: third, toHub: MAKER })]));
    expect(custodyParties(c)).toEqual([FARM, MAKER, third].sort());
  });
});

describe("fuzz (500 cases each)", () => {
  const uuid = fc.uuid();
  const did = fc.string({ minLength: 1, maxLength: 12 }).map((s) => `did:key:${s}`);
  const iso = fc.integer({ min: Date.parse("2000-01-01"), max: Date.parse("2100-01-01") }).map((ms) => new Date(ms).toISOString());

  const validEvent = fc.record({
    id: uuid, shipmentId: uuid, seq: fc.integer({ min: 1, max: 1000 }), transactionId: uuid,
    fromHub: did, toHub: did, other: fc.constantFrom("in_transit", "received", "exception"),
    location: fc.option(fc.string({ minLength: 1, maxLength: 50 }), { nil: undefined }),
    signedBy: fc.string({ minLength: 1 }), signature: fc.string({ minLength: 1, maxLength: 200 }), occurredAt: iso,
  }).map(({ seq, other, ...r }) => ({ ...r, sequenceNumber: seq, eventKind: seq === 1 ? "dispatched" : other }));

  it("accepts every valid event", () => {
    fc.assert(fc.property(validEvent, (e) => ShipmentEventSchema.safeParse(e).success), RUNS);
  });

  it("accepts every contiguous chain and rejects it once a gap is cut in", () => {
    const chainArb = fc.record({ shipmentId: uuid, n: fc.integer({ min: 3, max: 8 }) }).chain(({ shipmentId, n }) =>
      fc.tuple(fc.constant(shipmentId), fc.array(fc.record({ id: uuid, transactionId: uuid, from: did, to: did, occurredAt: iso }), { minLength: n, maxLength: n }))
    ).filter(([, es]) => new Set(es.map((e) => e.id)).size === es.length && new Set(es.map((e) => e.transactionId)).size === es.length)
      .map(([shipmentId, es]) => ({
        shipmentId,
        events: es.map((e, i) => ({
          id: e.id, shipmentId, sequenceNumber: i + 1, transactionId: e.transactionId, fromHub: e.from, toHub: e.to,
          eventKind: i === 0 ? "dispatched" : "in_transit", signedBy: "k", signature: "s", occurredAt: e.occurredAt,
        })),
      }));
    fc.assert(fc.property(chainArb, (c) => CustodyChainSchema.safeParse(c).success), RUNS);
    fc.assert(
      fc.property(chainArb, fc.nat(), (c, k) => {
        const events = c.events.filter((_, i) => i !== 1 + (k % (c.events.length - 2))); // remove a middle event: leaves a gap
        return !CustodyChainSchema.safeParse({ ...c, events }).success;
      }),
      RUNS
    );
  });

  it("never accepts arbitrary junk", () => {
    fc.assert(
      fc.property(fc.anything(), (x) => !ShipmentEventSchema.safeParse(x).success && !CustodyChainSchema.safeParse(x).success),
      RUNS
    );
  });

  it("rejects a valid event with one broken field", () => {
    fc.assert(
      fc.property(validEvent, fc.constantFrom("id", "shipmentId", "transactionId", "fromHub", "toHub", "eventKind", "occurredAt", "sequenceNumber"),
        (e, f) => !ShipmentEventSchema.safeParse({ ...e, [f]: 42.5 }).success),
      RUNS
    );
  });

  it("covers every event kind", () => {
    expect(new Set(SHIPMENT_EVENT_KINDS).size).toBe(4);
  });
});

describe("tables", () => {
  const fresh = () => {
    const db = createErpDb(":memory:");
    runMigrations(db);
    return db;
  };

  it("stores events and orders them by sequence", () => {
    const db = fresh();
    for (const e of [ev(2), ev(1), ev(3)]) db.insert(shipmentEvents).values(row(e)).run();
    const rows = db.select().from(shipmentEvents).where(eq(shipmentEvents.shipmentId, SHIP)).orderBy(shipmentEvents.sequenceNumber).all();
    expect(rows.map((r) => r.sequenceNumber)).toEqual([1, 2, 3]);
  });

  it("UPDATE on shipment_events fires the append-only trigger", () => {
    const db = fresh();
    const e = ev(1);
    db.insert(shipmentEvents).values(row(e)).run();
    expect(() => db.update(shipmentEvents).set({ location: "elsewhere" }).where(eq(shipmentEvents.id, e.id)).run()).toThrow(/append-only/);
    expect(() => db.update(shipmentEvents).set({ eventKind: "received" }).run()).toThrow(/append-only/);
    expect(db.select().from(shipmentEvents).get()!.location).toBeNull();
  });

  it("DELETE on shipment_events fires the append-only trigger", () => {
    const db = fresh();
    const e = ev(1);
    db.insert(shipmentEvents).values(row(e)).run();
    expect(() => db.delete(shipmentEvents).where(eq(shipmentEvents.id, e.id)).run()).toThrow(/append-only/);
    expect(() => db.delete(shipmentEvents).run()).toThrow(/append-only/);
    expect(db.select().from(shipmentEvents).all()).toHaveLength(1);
  });

  it("rejects a duplicate sequence number, a duplicate transaction and bad values", () => {
    const db = fresh();
    const e = ev(1);
    db.insert(shipmentEvents).values(row(e)).run();
    expect(() => db.insert(shipmentEvents).values(row(ev(1, { id: randomUUID(), transactionId: randomUUID(), eventKind: "dispatched" }))).run()).toThrow();
    expect(() => db.insert(shipmentEvents).values(row(ev(2, { transactionId: e.transactionId }))).run()).toThrow();
    expect(() => db.insert(shipmentEvents).values({ ...row(ev(2)), signature: "" }).run()).toThrow(); // unsigned
    expect(() => db.insert(shipmentEvents).values({ ...row(ev(2)), sequenceNumber: 0 }).run()).toThrow();
    expect(() => db.insert(shipmentEvents).values({ ...row(ev(2)), eventKind: "lost" }).run()).toThrow();
    expect(() => db.insert(shipmentEvents).values({ ...row(ev(1)), eventKind: "in_transit" }).run()).toThrow(); // event 1 not dispatched
    expect(() => db.insert(shipmentEvents).values({ ...row(ev(3)), eventKind: "dispatched" }).run()).toThrow();
  });

  it("pending_custody_events can be inserted and deleted, with its own constraints", () => {
    const db = fresh();
    const e = ev(4);
    const pending = { id: e.id, shipmentId: e.shipmentId, sequenceNumber: 4, transactionId: e.transactionId, fromHub: e.fromHub,
      toHub: e.toHub, eventKind: e.eventKind, location: null, signedBy: e.signedBy, signature: e.signature, occurredAt: e.occurredAt, queuedAt: "x" };
    db.insert(pendingCustodyEvents).values(pending).run();
    expect(() => db.insert(pendingCustodyEvents).values({ ...pending, id: randomUUID(), transactionId: randomUUID() }).run()).toThrow(); // same shipment+seq
    expect(() => db.insert(pendingCustodyEvents).values({ ...pending, id: randomUUID(), sequenceNumber: 5, transactionId: randomUUID(), eventKind: "lost" }).run()).toThrow();
    expect(() => db.insert(pendingCustodyEvents).values({ ...pending, id: randomUUID(), sequenceNumber: 0, transactionId: randomUUID() }).run()).toThrow();
    db.delete(pendingCustodyEvents).where(eq(pendingCustodyEvents.id, e.id)).run();
    expect(db.select().from(pendingCustodyEvents).all()).toHaveLength(0);
  });

  it("migrations apply cleanly on a fresh database and are repeatable", () => {
    const db = fresh();
    runMigrations(db);
    expect(db.select().from(shipmentEvents).all()).toHaveLength(0);
  });
});
