// TASK-UI-004: the service layer and stores, function by function. Every domainApi call is checked
// for its path, method and body, a strict answer, and each error the Hub can give. The Hub ports
// (hubApi) add the token, never send cookies, and map Hub errors. startHubEvents polls only while the
// event stream is down. The offline queue's IndexedDB storage, the conflict panel store and the
// read-only store are covered too.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { get, readable } from "svelte/store";

const idb = vi.hoisted(() => ({ data: new Map<string, unknown>(), stores: [] as Array<[string, string]> }));
vi.mock("idb-keyval", () => ({
  createStore: (db: string, name: string) => {
    idb.stores.push([db, name]);
    return { db, name };
  },
  set: async (k: string, v: unknown) => void idb.data.set(k, v),
  del: async (k: string) => void idb.data.delete(k),
  entries: async () => [...idb.data.entries()],
}));

import {
  setDomainPort, DomainHttpError, getProductionPlan, getLot, listBoms, getBom, getPurchaseOrder, resolveMatchException,
  disputeMatchException, getSalesOrder, listMenuItems, addMenuItem, updateMenuItem, acceptGuestOrder, declineGuestOrder,
  type DomainPort,
} from "../src/lib/services/domainApi.js";
import { hubPorts, connectHub, startHubEvents, pollHubStatus, HubApiError } from "../src/lib/services/hubApi.js";
import { setTenancyPort } from "../src/lib/services/tenancyApi.js";
import { startBusSubscriber } from "../src/lib/services/busSubscriber.js";
import { indexedDbStorage, offlineQueue } from "../src/lib/services/offlineQueue.js";
import { conflictStore, openConflict, closeConflict, type ConflictRecord } from "../src/lib/stores/conflict.js";
import { hubStatus, networkMode, readOnly } from "../src/lib/stores/hub.js";
import { eventStream } from "../src/lib/stores/sync.js";
import { createAgentStore } from "../src/lib/stores/agent.js";

const TOKEN = "e2e-token-0123456789abcdefghijklmnopqrstuv";
const ID = "aaaaaaaa-1111-4111-8111-111111111111";
const ID2 = "bbbbbbbb-2222-4222-8222-222222222222";
const T = "2026-12-01T08:00:00.000Z";

const plan = { planId: "p1", bomId: "b1", bomName: "Chair", targetQty: 1, unit: "ea", scheduledAt: T, status: "active", updatedAt: T, createdAt: T, bomVariant: null };
const lot = { lotId: "L1", sku: "MAIZE", description: "Maize", quantity: 10, unit: "kg", producedAt: T, expiresAt: null };
const bomSummary = { bomId: "b1", name: "Chair", variant: "Standard", version: 1, createdAt: T, nodeCount: 1 };
const node = { nodeId: "n1", componentId: "CHAIR", quantity: 1, unit: "ea", cost: 10, unpriced: false, substituted: false, children: [] };
const bom = { bomId: "b1", name: "Chair", variant: "Standard", version: 1, createdAt: T, totalCost: 10, portionCost: null, labourMinutes: null, unpricedComponents: [], tree: node };
const po = {
  poId: ID, supplierDid: "did:key:z6MkSupplier", supplierName: null, status: "received", currency: "ZAR", totalMinor: 100, lineCount: 0,
  openExceptions: 0, disputedExceptions: 0, sync: null, createdAt: T, updatedAt: T, lines: [], grns: [], invoices: [], exceptions: [],
};
const order = {
  orderId: ID, customerRef: "EO-7K2Q9M", customerDid: null, variant: "Standard", status: "draft", currency: "ZAR", totalMinor: 0, lineCount: 0,
  lease: null, createdAt: T, updatedAt: T, lines: [], dispatches: [], invoices: [],
};
const item = { itemId: ID, name: "Soup", description: "", category: null, priceMinor: 6_500, currency: "ZAR", available: true, position: 0, updatedAt: T };
const decision = { exceptionId: ID, poId: ID2, poStatus: "paid" };
const guest = { guest: { reference: "EO-7K2Q9M", guestName: "Ayanda", guestPhone: "0825550101", note: null, decision: "declined", declineReason: "Closed" } };

/** A DomainPort that records every call and answers from `answer`. */
function recordingPort(answer: (method: string, path: string) => unknown) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const port: DomainPort = {
    get: async (path) => (calls.push({ method: "GET", path }), answer("GET", path)),
    post: async (path) => (calls.push({ method: "POST", path }), answer("POST", path)),
    send: async (method, path, body) => (calls.push({ method, path, body }), answer(method, path)),
  };
  return { port, calls };
}

afterEach(() => {
  setDomainPort(null);
  setTenancyPort(null);
  vi.useRealTimers();
});

describe("domainApi: every call, its path and a strict answer", () => {
  const cases: Array<{ name: string; run: () => Promise<unknown>; method: string; path: string; body?: unknown; answer: unknown; data: unknown }> = [
    { name: "getProductionPlan", run: () => getProductionPlan("p/1"), method: "GET", path: "/api/p2i/plans/p%2F1", answer: { plan }, data: plan },
    { name: "getLot", run: () => getLot("L 1"), method: "GET", path: "/api/p2i/lots/L%201", answer: { lot }, data: lot },
    { name: "listBoms", run: () => listBoms(), method: "GET", path: "/api/bom", answer: { boms: [bomSummary] }, data: [bomSummary] },
    { name: "getBom", run: () => getBom("b1"), method: "GET", path: "/api/bom/b1", answer: { bom }, data: bom },
    { name: "getPurchaseOrder", run: () => getPurchaseOrder(ID), method: "GET", path: `/api/p2p/orders/${ID}`, answer: { order: po }, data: po },
    { name: "resolveMatchException", run: () => resolveMatchException(ID), method: "POST", path: `/api/p2p/exceptions/${ID}/resolve`, answer: decision, data: decision },
    { name: "disputeMatchException", run: () => disputeMatchException(ID), method: "POST", path: `/api/p2p/exceptions/${ID}/dispute`, answer: decision, data: decision },
    { name: "getSalesOrder", run: () => getSalesOrder(ID), method: "GET", path: `/api/o2c/orders/${ID}`, answer: { order }, data: order },
    { name: "listMenuItems", run: () => listMenuItems(), method: "GET", path: "/api/menu", answer: { items: [item] }, data: [item] },
    {
      name: "addMenuItem", run: () => addMenuItem({ name: "Soup", priceMinor: 6_500 }), method: "POST", path: "/api/menu",
      body: { name: "Soup", priceMinor: 6_500 }, answer: { item }, data: item,
    },
    {
      name: "updateMenuItem", run: () => updateMenuItem(ID, { available: false }), method: "PATCH", path: `/api/menu/${ID}`,
      body: { available: false }, answer: { item }, data: item,
    },
    { name: "acceptGuestOrder", run: () => acceptGuestOrder(ID), method: "POST", path: `/api/guest-orders/${ID}/accept`, answer: guest, data: guest },
    {
      name: "declineGuestOrder with a reason", run: () => declineGuestOrder(ID, "Closed"), method: "POST", path: `/api/guest-orders/${ID}/decline`,
      body: { reason: "Closed" }, answer: guest, data: guest,
    },
    {
      name: "declineGuestOrder without a reason", run: () => declineGuestOrder(ID, ""), method: "POST", path: `/api/guest-orders/${ID}/decline`,
      body: {}, answer: guest, data: guest,
    },
  ];

  for (const c of cases) {
    it(`${c.name}: not connected, then the right call and a typed answer`, async () => {
      expect(await c.run()).toEqual({ ok: false, reason: "not-connected" });
      const { port, calls } = recordingPort(() => c.answer);
      setDomainPort(port);
      expect(await c.run()).toEqual({ ok: true, data: c.data });
      expect(calls).toEqual([{ method: c.method, path: c.path, ...(c.body === undefined ? {} : { body: c.body }) }]);
    });

    it(`${c.name}: an extra field is refused`, async () => {
      const extra = (o: unknown) => ({ ...(o as object), costOfGoods: 1 });
      setDomainPort(recordingPort(() => extra(c.answer)).port);
      expect(await c.run()).toEqual({ ok: false, reason: "failed" });
    });
  }

  it("maps each Hub error: 404 not-found, 403 not-enabled, 409 rejected, anything else failed", async () => {
    for (const [status, reason] of [[404, "not-found"], [403, "not-enabled"], [409, "rejected"], [500, "failed"]] as const) {
      setDomainPort(recordingPort(() => { throw new DomainHttpError(status); }).port);
      expect(await addMenuItem({ name: "Soup", priceMinor: 1 })).toEqual({ ok: false, reason });
      expect(await acceptGuestOrder(ID)).toEqual({ ok: false, reason });
    }
    setDomainPort(recordingPort(() => { throw new TypeError("network down"); }).port);
    expect(await listBoms()).toEqual({ ok: false, reason: "failed" });
  });

  it("a port that cannot send commands reads as not connected for commands only", async () => {
    setDomainPort({ get: async () => ({ items: [item] }) });
    expect(await listMenuItems()).toEqual({ ok: true, data: [item] });
    expect(await addMenuItem({ name: "Soup", priceMinor: 1 })).toEqual({ ok: false, reason: "not-connected" });
    expect(await resolveMatchException(ID)).toEqual({ ok: false, reason: "not-connected" });
  });
});

describe("hubApi: the Hub ports", () => {
  type Seen = { path: string; init: RequestInit };
  function fakeFetch(respond: (path: string, init: RequestInit) => Response) {
    const seen: Seen[] = [];
    const doFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input);
      seen.push({ path, init });
      return respond(path, init);
    }) as typeof fetch;
    return { doFetch, seen };
  }
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("domain post and send: the token, no cookies, JSON body; a Hub error becomes a DomainHttpError", async () => {
    const { doFetch, seen } = fakeFetch((path) => (path.endsWith("/accept") ? json({ code: "ALREADY_DECIDED" }, 409) : json({ ok: 1 })));
    const { domain } = hubPorts(TOKEN, doFetch);
    expect(await domain.send!("PATCH", "/api/menu/x", { available: false })).toEqual({ ok: 1 });
    expect(seen[0]).toMatchObject({ path: "/api/menu/x", init: { method: "PATCH", credentials: "omit", body: "{\"available\":false}" } });
    expect(seen[0]!.init.headers).toEqual({ "content-type": "application/json", authorization: `Bearer ${TOKEN}` });
    await expect(domain.post!("/api/guest-orders/x/accept")).rejects.toEqual(new DomainHttpError(409));
    expect(seen[1]!.init).toMatchObject({ method: "POST", credentials: "omit" });
  });

  it("refuses a path outside /api/ before any request", async () => {
    const { doFetch, seen } = fakeFetch(() => json({}));
    const { domain, tenancy } = hubPorts(TOKEN, doFetch);
    await expect(domain.get("https://evil.invalid/api/hub")).rejects.toEqual(new DomainHttpError(400));
    await expect(domain.get("/api/../secret")).rejects.toEqual(new DomainHttpError(400));
    await expect(tenancy.getOnboarding!()).resolves.toEqual({});
    expect(seen.map((s) => s.path)).toEqual(["/api/onboarding"]);
  });

  it("keeps the Hub's error code only when it is plain upper case", async () => {
    let body: unknown = { code: "NO_SEEDNODE" };
    const { doFetch } = fakeFetch(() => (typeof body === "string" ? new Response(body, { status: 409 }) : json(body, 409)));
    const { tenancy } = hubPorts(TOKEN, doFetch);
    await expect(tenancy.buySeatBlock!()).rejects.toEqual(new HubApiError(409, "NO_SEEDNODE"));
    body = { code: "<script>" };
    await expect(tenancy.buySeatBlock!()).rejects.toMatchObject({ status: 409, code: null });
    body = "not json";
    await expect(tenancy.activate!()).rejects.toMatchObject({ status: 409, code: null });
  });
});

describe("hubApi: startHubEvents and pollHubStatus", () => {
  beforeEach(() => {
    hubStatus.set("draft");
    networkMode.set("online");
  });

  it("does nothing before a Hub is connected", () => {
    const stop = startHubEvents(() => {});
    expect(typeof stop).toBe("function");
    stop();
  });

  it("polls status only while the stream is down, and stops when it is live again", async () => {
    vi.useFakeTimers();
    let streamUp = false;
    let snapshots = 0;
    const doFetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/events") {
        if (!streamUp) return new Response("down", { status: 503 });
        const event = `data: ${JSON.stringify({ type: "snapshot", networkMode: "online", status: "active", queued: 0 })}\n\n`;
        return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(event)) }), { status: 200 });
      }
      if (path === "/api/hub") {
        snapshots += 1;
        return new Response(JSON.stringify({ name: "Test Hub", vertical: "Farm", status: "suspended", networkMode: "island" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const env = { location: { hash: `#token=${TOKEN}`, pathname: "/hub", search: "" }, storage: { getItem: () => null, setItem: () => {} }, replaceUrl: () => {} };
    expect(connectHub(env, doFetch)).toBe(true);

    const stop = startHubEvents(() => {}, { pollMs: 1_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(get(eventStream)).toBe("down");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(snapshots).toBeGreaterThanOrEqual(1);
    expect(get(hubStatus)).toBe("suspended");
    expect(get(networkMode)).toBe("island");

    streamUp = true;
    await vi.advanceTimersByTimeAsync(2_000); // the subscriber's retry wait
    expect(get(eventStream)).toBe("live");
    const after = snapshots;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(snapshots).toBe(after); // no polling while live
    stop();
  });

  it("pollHubStatus: skips an invalid answer, keeps the mode when none is sent, and stops", async () => {
    vi.useFakeTimers();
    const answers: unknown[] = [{ name: "" }, { name: "Test Hub", vertical: "Farm", status: "active" }];
    setTenancyPort({ getHubSnapshot: async () => answers.shift() });
    networkMode.set("island");
    const stop = pollHubStatus(500);
    await vi.advanceTimersByTimeAsync(500);
    expect(get(hubStatus)).toBe("draft");
    await vi.advanceTimersByTimeAsync(500);
    expect(get(hubStatus)).toBe("active");
    expect(get(networkMode)).toBe("island");
    stop();
    hubStatus.set("draft");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(get(hubStatus)).toBe("draft");
  });
});

describe("busSubscriber: the default wait", () => {
  it("retries after its own timer, and stop() ends the wait at once", async () => {
    vi.useFakeTimers();
    let opens = 0;
    const stop = startBusSubscriber(async () => {
      opens += 1;
      throw new Error("down");
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(opens).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(opens).toBe(2);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(opens).toBe(2);
  });
});

describe("offlineQueue: IndexedDB storage", () => {
  it("puts, lists and removes through idb-keyval in its own store; offlineQueue() is one queue", async () => {
    idb.data.clear();
    const storage = indexedDbStorage();
    expect(idb.stores.at(-1)).toEqual(["sapps-offline", "actions"]);
    const action = { id: "a1", kind: "x" } as never;
    await storage.put("a1", action);
    expect(await storage.all()).toEqual([["a1", action]]);
    await storage.remove("a1");
    expect(await storage.all()).toEqual([]);
    expect(offlineQueue()).toBe(offlineQueue());
  });
});

describe("stores", () => {
  it("conflict panel: open shows the record, close clears it", () => {
    const record = { title: "PO 1" } as unknown as ConflictRecord;
    openConflict(record);
    expect(get(conflictStore)).toEqual({ open: true, record });
    closeConflict();
    expect(get(conflictStore)).toEqual({ open: false, record: null });
  });

  it("readOnly: only an active Hub can edit", () => {
    for (const s of ["draft", "suspended", "terminated"] as const) {
      hubStatus.set(s);
      expect(get(readOnly)).toBe(true);
    }
    hubStatus.set("active");
    expect(get(readOnly)).toBe(false);
  });

  it("agent chat: clear empties the history", async () => {
    const store = createAgentStore(readable(true));
    store.setPort({ chat: async () => ({ reply: { text: "Hello" } }) });
    await store.send("Hi");
    expect(get(store).messages.length).toBeGreaterThan(0);
    store.clear();
    expect(get(store)).toMatchObject({ sending: false, messages: [] });
  });
});
