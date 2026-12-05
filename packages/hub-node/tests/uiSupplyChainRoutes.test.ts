// TASK-UI-024 (Hub side): the /api/supply-chain/ routes.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createErpDb, runMigrations, pendingCustodyEvents, shipmentEvents } from "@sapps/erp-domain/db";
import type { Vertical } from "@sapps/shared-schemas";
import { supplyChainRoute } from "../src/uiSupplyChainRoutes.js";
import { RouteError } from "../src/uiRouteKit.js";

const ME = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const OTHER = "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";

function setup() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  const shipmentId = randomUUID();
  const base = (seq: number) => ({
    id: randomUUID(), shipmentId, sequenceNumber: seq, transactionId: randomUUID(), fromHub: seq === 1 ? ME : OTHER, toHub: OTHER,
    eventKind: seq === 1 ? "dispatched" : "in_transit", location: null, signedBy: `${ME}#k`, signature: "c2ln", occurredAt: `2026-11-0${seq}T00:00:00.000Z`,
  });
  db.insert(shipmentEvents).values({ ...base(1), createdAt: "2026-11-01T00:00:00.000Z" }).run();
  db.insert(pendingCustodyEvents).values({ ...base(3), queuedAt: "2026-11-03T00:00:00.000Z" }).run();
  return { db, shipmentId };
}
const call = (db: ReturnType<typeof setup>["db"], path: string, vertical: Vertical = "Farm", method = "GET") =>
  supplyChainRoute({ erpDb: db, vertical, hubNameOf: (d) => (d === ME ? "Green Farm" : null) }, method, new URL(path, "http://127.0.0.1"));
const status = (fn: () => unknown) => {
  try {
    fn();
    return 200;
  } catch (e) {
    if (e instanceof RouteError) return e.status;
    throw e;
  }
};

describe("supplyChainRoute", () => {
  it("lists shipments and gives a timeline with the gap; only this Hub is named", () => {
    const { db, shipmentId } = setup();
    expect(call(db, "/api/supply-chain/shipments")).toMatchObject({ shipments: [{ shipmentId, eventCount: 1, waitingFor: 2, sync: "pending" }] });
    const body = call(db, `/api/supply-chain/shipments/${shipmentId}`) as { timeline: { steps: unknown[] } };
    expect(body.timeline.steps).toEqual([
      expect.objectContaining({ kind: "event", sequenceNumber: 1, reportedBy: { did: ME, name: "Green Farm" }, goingTo: { did: OTHER, name: null } }),
      { kind: "gap", from: 2, to: 2 },
      expect.objectContaining({ kind: "event", sequenceNumber: 3, inChain: false }),
    ]);
    expect(JSON.stringify(body)).not.toContain("c2ln");
  });

  it("errors: 404 unknown, 400 bad query, 405 write", () => {
    const { db } = setup();
    expect(status(() => call(db, `/api/supply-chain/shipments/${randomUUID()}`))).toBe(404);
    expect(status(() => call(db, "/api/supply-chain/other"))).toBe(404);
    expect(status(() => call(db, "/api/supply-chain/shipments?limit=0"))).toBe(400);
    expect(status(() => call(db, "/api/supply-chain/shipments?x=1"))).toBe(400);
    expect(status(() => call(db, "/api/supply-chain/shipments", "Farm", "POST"))).toBe(405);
  });

  it("the rule pack decides: Eatery, Workshop and Real Estate get 403", () => {
    const { db } = setup();
    for (const v of ["Eatery", "Workshop", "RealEstate"] as const) expect(status(() => call(db, "/api/supply-chain/shipments", v))).toBe(403);
    for (const v of ["Reseller", "Manufacturer", "Farm"] as const) expect(status(() => call(db, "/api/supply-chain/shipments", v))).toBe(200);
    expect(call(db, "/api/supply-chainx")).toBeNull();
  });
});
