// TASK-UI-024 (domain side): shipment list and custody timeline with gaps.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { pendingCustodyEvents, shipmentEvents } from "../src/db/schema.js";
import { buildTimeline, getCustodyTimeline, listShipments, ShipmentListFilterSchema, ShipmentSummarySchema } from "../src/supply-chain/views.js";

const FARM = "did:key:z6MkFarmAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const MILL = "did:key:z6MkMillBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const KINDS = { 1: "dispatched", 2: "in_transit", 3: "in_transit", 4: "received" } as Record<number, string>;

function setup() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  return db;
}
type Db = ReturnType<typeof setup>;

const row = (shipmentId: string, seq: number, day: number) => ({
  id: randomUUID(), shipmentId, sequenceNumber: seq, transactionId: randomUUID(), fromHub: seq === 1 ? FARM : MILL, toHub: MILL,
  eventKind: KINDS[seq] ?? "in_transit", location: seq === 2 ? "N1 Bloemfontein" : null, signedBy: `${FARM}#key-1`, signature: "c2lnbmF0dXJl",
  occurredAt: `2026-11-0${day}T08:00:00.000Z`,
});
function stored(db: Db, shipmentId: string, seqs: number[]) {
  for (const s of seqs) db.insert(shipmentEvents).values({ ...row(shipmentId, s, s), createdAt: "2026-11-09T00:00:00.000Z" }).run();
}
function queued(db: Db, shipmentId: string, seqs: number[]) {
  for (const s of seqs) db.insert(pendingCustodyEvents).values({ ...row(shipmentId, s, s), queuedAt: `2026-11-0${s}T09:00:00.000Z` }).run();
}

describe("buildTimeline (pure)", () => {
  const e = (n: number) => ({ sequenceNumber: n });
  it("a full chain has no gap", () => {
    expect(buildTimeline([e(1), e(2)], [])).toEqual([{ event: e(1), inChain: true }, { event: e(2), inChain: true }]);
  });
  it("one gap step per run of missing numbers; early events at their own number", () => {
    expect(buildTimeline([e(1), e(2)], [e(6), e(4)])).toEqual([
      { event: e(1), inChain: true }, { event: e(2), inChain: true },
      { from: 3, to: 3 }, { event: e(4), inChain: false }, { from: 5, to: 5 }, { event: e(6), inChain: false },
    ]);
    expect(buildTimeline([], [e(1_000)])).toEqual([{ from: 1, to: 999 }, { event: e(1_000), inChain: false }]);
  });
});

describe("listShipments", () => {
  it("latest activity first, with counts, the latest event and what is missing", () => {
    const db = setup();
    const a = randomUUID();
    const b = randomUUID();
    stored(db, a, [1, 2, 3, 4]);
    stored(db, b, [1, 2]);
    queued(db, b, [4, 5]);

    const list = listShipments(db);
    expect(list.map((s) => s.shipmentId)).toEqual([b, a]); // b's last queued event is the newest activity
    expect(list[0]).toMatchObject({ eventCount: 2, pendingCount: 2, latestKind: "in_transit", waitingFor: 3, sync: "pending", dispatchedAt: "2026-11-01T08:00:00.000Z" });
    expect(list[1]).toMatchObject({ eventCount: 4, pendingCount: 0, latestKind: "received", latestAt: "2026-11-04T08:00:00.000Z", waitingFor: null, sync: "synced" });
    for (const s of list) expect(() => ShipmentSummarySchema.parse(s)).not.toThrow();
    expect(listShipments(db, { limit: 1 })).toHaveLength(1);
    expect(listShipments(setup())).toEqual([]);
    expect(ShipmentListFilterSchema.safeParse({ limit: 0 }).success).toBe(false);
  });

  it("a shipment known only from early events is listed with nothing stored yet", () => {
    const db = setup();
    const c = randomUUID();
    queued(db, c, [3]);
    expect(listShipments(db)).toEqual([expect.objectContaining({ shipmentId: c, eventCount: 0, latestKind: null, dispatchedAt: null, waitingFor: 1, sync: "pending" })]);
  });
});

describe("getCustodyTimeline", () => {
  it("events in order, the gap at the missing number, early events marked; no signatures or key references", () => {
    const db = setup();
    const id = randomUUID();
    stored(db, id, [1, 2]);
    queued(db, id, [4]);
    const t = getCustodyTimeline(db, id, { nameOf: (d) => (d === MILL ? "Maize Mill" : null) })!;
    expect(t).toMatchObject({ shipmentId: id, eventCount: 2, pendingCount: 1, sync: "pending" });
    expect(t.steps.map((s) => (s.kind === "gap" ? `gap ${s.from}-${s.to}` : `${s.sequenceNumber}${s.inChain ? "" : " early"}`))).toEqual(["1", "2", "gap 3-3", "4 early"]);
    expect(t.steps[0]).toMatchObject({ eventKind: "dispatched", reportedBy: { did: FARM, name: null }, goingTo: { did: MILL, name: "Maize Mill" } });
    expect(t.steps[1]).toMatchObject({ location: "N1 Bloemfontein", reportedBy: { name: "Maize Mill" } });
    const text = JSON.stringify(t);
    for (const secret of ["c2lnbmF0dXJl", "#key-1", "transactionId"]) expect(text).not.toContain(secret);
  });

  it("a complete chain has no gap; unknown and malformed ids give null", () => {
    const db = setup();
    const id = randomUUID();
    stored(db, id, [1, 2, 3, 4]);
    const t = getCustodyTimeline(db, id)!;
    expect(t.steps.every((s) => s.kind === "event" && s.inChain)).toBe(true);
    expect(t.sync).toBe("synced");
    expect(getCustodyTimeline(db, randomUUID())).toBeNull();
    expect(getCustodyTimeline(db, "' OR 1=1")).toBeNull();
  });
});
