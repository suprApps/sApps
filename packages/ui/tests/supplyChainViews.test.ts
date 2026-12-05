// TASK-UI-024: supply-chain labels, the domain API calls, and the custody timeline.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "svelte/server";
import { getCustodyTimeline, listShipments, setDomainPort, type CustodyTimeline } from "../src/lib/services/domainApi.js";
import { gapLabel, when } from "../src/lib/supplyChainView.js";
import Timeline from "../src/lib/components/erp/CustodyTimeline.svelte";
import HubName from "../src/lib/components/HubName.svelte";

const ID = "aaaaaaaa-1111-4111-8111-111111111111";
const FARM = { did: "did:key:z6MkFarmAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", name: "Green Farm" };
const MILL = { did: "did:key:z6MkMillBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", name: null };
const event = (n: number, kind: "dispatched" | "in_transit" | "received" | "exception", inChain = true) => ({
  kind: "event" as const, sequenceNumber: n, eventKind: kind, reportedBy: n === 1 ? FARM : MILL, goingTo: MILL, location: n === 2 ? "N1 Bloemfontein" : null,
  occurredAt: `2026-11-0${n}T08:30:00.000Z`, inChain,
});
const timeline = (steps: CustodyTimeline["steps"]): CustodyTimeline => ({ shipmentId: ID, steps, eventCount: 2, pendingCount: 1, sync: "pending" });

afterEach(() => setDomainPort(null));

describe("labels", () => {
  it("gap text, Hub labels and times", () => {
    expect(gapLabel({ kind: "gap", from: 3, to: 3 })).toBe("Waiting for event #3");
    expect(gapLabel({ kind: "gap", from: 3, to: 7 })).toBe("Waiting for events #3 to #7");
    const named = render(HubName, { props: FARM }).body;
    expect(named).toContain("Green Farm");
    expect(named).toContain("(did:key:z6MkF…AAAAA)"); // a self-chosen name never hides the DID
    expect(named).toContain(`title="${FARM.did}"`);
    expect(render(HubName, { props: MILL }).body).toContain("did:key:z6MkM…BBBBB");
    expect(when("2026-11-04T08:30:00.000Z")).toBe("2026-11-04 08:30");
  });
});

describe("domainApi: supply chain", () => {
  it("lists shipments and reads a timeline through strict schemas", async () => {
    const shipment = { shipmentId: ID, eventCount: 2, pendingCount: 1, latestKind: "in_transit", latestAt: "x", dispatchedAt: "x", waitingFor: 3, sync: "pending" };
    const get = vi.fn(async (_path: string): Promise<unknown> => ({ shipments: [shipment] }));
    setDomainPort({ get });
    expect(await listShipments()).toEqual({ ok: true, data: [shipment] });
    expect(get).toHaveBeenCalledWith("/api/supply-chain/shipments");
    get.mockResolvedValueOnce({ timeline: timeline([{ ...event(1, "dispatched"), signature: "c2ln" } as never]) });
    expect(await getCustodyTimeline(ID)).toEqual({ ok: false, reason: "failed" }); // a signature is refused
    get.mockResolvedValueOnce({ timeline: timeline([event(1, "dispatched"), { kind: "gap", from: 2, to: 2 }]) });
    expect(await getCustodyTimeline(ID)).toMatchObject({ ok: true, data: { steps: [{ kind: "event" }, { kind: "gap", from: 2 }] } });
  });
});

describe("CustodyTimeline", () => {
  it("events in order, the gap at its place, early events marked", () => {
    const html = render(Timeline, { props: { timeline: timeline([event(1, "dispatched"), event(2, "in_transit"), { kind: "gap", from: 3, to: 3 }, event(4, "received", false)]) } }).body;
    const order = ["#1 Dispatched", "#2 In transit", "Waiting for event #3", "#4 Received"].map((t) => html.indexOf(t));
    expect(order.every((p) => p >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain("reported by <span");
    expect(html).toContain("Green Farm");
    expect(html).toContain("N1 Bloemfontein");
    expect(html).toContain("Arrived early");
  });

  it("a complete chain has no gap and no early marker", () => {
    const html = render(Timeline, { props: { timeline: { ...timeline([event(1, "dispatched"), event(2, "exception")]), pendingCount: 0, sync: "synced" } } }).body;
    expect(html).not.toContain("Waiting for event");
    expect(html).not.toContain("Arrived early");
    expect(html).toContain("#2 Problem reported");
  });
});
