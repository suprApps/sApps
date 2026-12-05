// TASK-UI-031 (Hub side): the guest door (public menu, guest orders) and the owner's menu routes.
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { createHub, transitionHubStatus } from "@sapps/hub-tenancy";
import { hubUsers } from "@sapps/hub-tenancy/db";
import { addMenuItem, getSalesOrderView, listSalesOrders } from "@sapps/erp-domain";
import type { Vertical } from "@sapps/shared-schemas";
import { startHub, startPublicServer, startUiServer, type Hub, type PublicServer, type PublicServerOptions, type UiServer } from "../src/index.js";

const PASS = "correct horse battery staple";
const TENANCY_ID = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const USER = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const TOKEN = "test-token-0123456789abcdefghijklmnopqrstuv";

const cleanup: string[] = [];
const hubs: Hub[] = [];
const servers: Array<UiServer | PublicServer> = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
  while (hubs.length) await hubs.pop()!.stop();
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sapps-public-"));
  cleanup.push(d);
  return d;
};

async function eatery(opts: { vertical?: Vertical; active?: boolean; limits?: PublicServerOptions["limits"] } = {}) {
  const d = tmp();
  const vertical = opts.vertical ?? "Eatery";
  const hub = await startHub({ hubId: "cafe", vertical, dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: PASS, createKeyIfMissing: true, transport: async () => {} });
  hubs.push(hub);
  createHub(hub.tenancyDb, { name: "Cafe Rosa", vertical }, { issueDid: () => ({ did: hub.did }), newId: () => TENANCY_ID });
  if (opts.active !== false) transitionHubStatus(hub.tenancyDb, TENANCY_ID, "active");
  hub.tenancyDb.insert(hubUsers).values({ did: USER, hubId: TENANCY_ID, name: "Owner", role: "owner", status: "active", addedAt: "2026-11-01T00:00:00.000Z", deactivatedAt: null }).run();
  const soup = addMenuItem(hub.erpDb, TENANCY_ID, { name: "Tomato soup", priceMinor: 6_500, category: "Starters" });
  const curry = addMenuItem(hub.erpDb, TENANCY_ID, { name: "Lamb curry", priceMinor: 14_000, available: false });
  const site = join(d, "build");
  mkdirSync(join(site, "_app", "immutable"), { recursive: true });
  writeFileSync(join(site, "index.html"), "<!doctype html><title>shell</title>");
  writeFileSync(join(site, "_app", "immutable", "app.js"), "console.log(1)");
  writeFileSync(join(d, "secret.txt"), "top secret");
  const pub = await startPublicServer(hub, { hubId: TENANCY_ID, host: "127.0.0.1", port: 0, staticDir: site, ...(opts.limits ? { limits: opts.limits } : {}) });
  servers.push(pub);
  return { hub, pub, soup, curry };
}

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
function call(port: number, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((ok, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: init.method ?? "GET", headers: { host: `127.0.0.1:${port}`, ...init.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", fail);
    if (init.body) req.write(init.body);
    req.end();
  });
}
const json = (r: Res) => JSON.parse(r.body);
const order = (port: number, body: unknown, type = "application/json") =>
  call(port, `/public/v1/hubs/${TENANCY_ID}/orders`, { method: "POST", headers: { "content-type": type }, body: typeof body === "string" ? body : JSON.stringify(body) });
const menu = (port: number, hubId = TENANCY_ID) => call(port, `/public/v1/hubs/${hubId}/menu`);

describe("public server: menu", () => {
  it("an active Eatery shows its public menu: name, description, category, price, availability, nothing else", async () => {
    const { pub, hub } = await eatery();
    const r = await menu(pub.port);
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    const body = json(r);
    expect(body.hub).toEqual({ name: "Cafe Rosa" });
    expect(body.items.map((i: { name: string; available: boolean }) => [i.name, i.available])).toEqual([["Lamb curry", false], ["Tomato soup", true]]);
    for (const i of body.items) expect(Object.keys(i).sort()).toEqual(["available", "category", "currency", "description", "itemId", "name", "priceMinor"]);
    expect(r.body).not.toContain(hub.did);
    expect(r.body).not.toMatch(/position|updatedAt|hubId|status|seat|owner/i);
  });

  it("a draft or suspended Hub, another Hub id, or a non-Eatery looks like no Hub", async () => {
    const draft = await eatery({ active: false });
    expect((await menu(draft.pub.port)).status).toBe(404);
    const { pub, hub } = await eatery();
    expect((await menu(pub.port, "11111111-2222-4333-8444-555555555555")).status).toBe(404);
    transitionHubStatus(hub.tenancyDb, TENANCY_ID, "suspended");
    expect(json(await menu(pub.port))).toEqual({ code: "NOT_FOUND" });
    const farm = await eatery({ vertical: "Farm" });
    expect((await menu(farm.pub.port)).status).toBe(404);
  });
});

describe("public server: guest orders", () => {
  it("takes an order priced from the menu: a draft sales order, the guest's contact kept for the owner", async () => {
    const { pub, hub, soup } = await eatery();
    const r = await order(pub.port, { guestName: "Ayanda", guestPhone: "082 555 0101", note: "Table 4", lines: [{ itemId: soup.itemId, quantity: 2 }] });
    expect(r.status).toBe(201);
    const receipt = json(r).order;
    expect(receipt).toMatchObject({ reference: expect.stringMatching(/^EO-[2-9A-Z]{6}$/), currency: "ZAR", totalMinor: 13_000, lines: [{ name: "Tomato soup", quantity: 2, unitPriceMinor: 6_500, lineTotalMinor: 13_000 }] });
    expect(r.body).not.toContain("082 555 0101"); // the receipt does not echo the phone number
    const [so] = listSalesOrders(hub.erpDb);
    expect(so).toMatchObject({ customerRef: receipt.reference, status: "draft" });
    expect(getSalesOrderView(hub.erpDb, so!.orderId)!.guest).toEqual({ reference: receipt.reference, guestName: "Ayanda", guestPhone: "082 555 0101", note: "Table 4", decision: "waiting", declineReason: null });
  });

  it("refusals say why in words a guest can read; nothing is stored", async () => {
    const { pub, hub, soup, curry } = await eatery();
    const refused = await order(pub.port, { guestName: "A", guestPhone: "0825550101", lines: [{ itemId: curry.itemId, quantity: 1 }] });
    expect([refused.status, json(refused)]).toEqual([422, { code: "ORDER_REFUSED", reason: "Lamb curry is not available right now" }]);
    expect((await order(pub.port, { guestName: "A", guestPhone: "0825550101", lines: [{ itemId: soup.itemId, quantity: 1 }], priceMinor: 1 })).status).toBe(422);
    expect((await order(pub.port, "{nope")).status).toBe(400);
    expect((await order(pub.port, { a: 1 }, "text/plain")).status).toBe(415);
    expect((await order(pub.port, { note: "x".repeat(20_000) })).status).toBe(413);
    expect((await call(pub.port, `/public/v1/hubs/${TENANCY_ID}/orders`)).status).toBe(405);
    expect(listSalesOrders(hub.erpDb)).toEqual([]);
  });

  it("limits: per address and in all", async () => {
    const { pub, soup } = await eatery({ limits: { ordersPer10Minutes: 2, menuPerMinute: 3 } });
    const good = { guestName: "A", guestPhone: "0825550101", lines: [{ itemId: soup.itemId, quantity: 1 }] };
    expect((await order(pub.port, good)).status).toBe(201);
    expect((await order(pub.port, good)).status).toBe(201);
    expect(json(await order(pub.port, good))).toEqual({ code: "TOO_MANY_REQUESTS" });
    for (let i = 0; i < 3; i++) expect((await menu(pub.port)).status).toBe(200);
    expect((await menu(pub.port)).status).toBe(429);
  });
});

describe("public server: what it serves", () => {
  it("consumer pages and assets only; no owner API, no other page, nothing outside the build", async () => {
    const { pub } = await eatery();
    const page = await call(pub.port, `/eatout/${TENANCY_ID}`);
    expect([page.status, page.body]).toEqual([200, "<!doctype html><title>shell</title>"]);
    expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect((await call(pub.port, "/_app/immutable/app.js")).headers["cache-control"]).toContain("immutable");
    for (const p of ["/api/hub", "/api/menu", "/hub", "/onboarding", "/", "/_app/../../secret.txt", "/_app/%2e%2e/%2e%2e/secret.txt", "/public/v1/other"]) {
      const r = await call(pub.port, p);
      expect(r.status, p).toBe(404);
      expect(r.body).not.toContain("top secret");
    }
  });
});

describe("owner menu routes", () => {
  async function owner(vertical: Vertical = "Eatery") {
    const { hub } = await eatery({ vertical });
    const ui = await startUiServer(hub, { hubId: TENANCY_ID, userDid: USER, token: TOKEN });
    servers.push(ui);
    const send = (path: string, method = "GET", body?: unknown) =>
      call(ui.port, path, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { hub, send };
  }

  it("list, add and edit; only named fields change; bad bodies are refused", async () => {
    const { send } = await owner();
    expect(json(await send("/api/menu")).items).toHaveLength(2);
    const added = await send("/api/menu", "POST", { name: "Chicken pie", priceMinor: 9_000, description: "Flaky" });
    expect(added.status).toBe(200);
    const item = json(added).item;
    const edited = json(await send(`/api/menu/${item.itemId}`, "PATCH", { available: false }));
    expect(edited.item).toMatchObject({ name: "Chicken pie", description: "Flaky", priceMinor: 9_000, available: false });
    expect((await send("/api/menu", "POST", { name: "", priceMinor: 1 })).status).toBe(400);
    expect((await send("/api/menu", "POST", { name: "X", priceMinor: 1, costMinor: 1 })).status).toBe(400);
    expect((await send(`/api/menu/${item.itemId}`, "PATCH", {})).status).toBe(400);
    expect((await send("/api/menu/11111111-2222-4333-8444-555555555555", "PATCH", { priceMinor: 1 })).status).toBe(404);
    expect((await send("/api/menu", "DELETE")).status).toBe(405);
    expect((await send("/api/menu?x=1")).status).toBe(400);
  });

  it("a suspended Hub cannot change its listings; every kind of Hub may keep them", async () => {
    const { hub, send } = await owner();
    transitionHubStatus(hub.tenancyDb, TENANCY_ID, "suspended");
    expect(json(await send("/api/menu", "POST", { name: "X", priceMinor: 1 }))).toEqual({ code: "HUB_READ_ONLY" });
    expect((await send("/api/menu")).status).toBe(200); // reading still works
    const farm = await owner("Farm");
    expect((await farm.send("/api/menu")).status).toBe(200);
    expect((await farm.send("/api/menu", "POST", { name: "Maize, 50 kg", priceMinor: 45_000 })).status).toBe(200);
  });
});

describe("public server: catalogue", () => {
  const catalogue = (port: number, query = "") => call(port, `/public/v1/hubs/${TENANCY_ID}/catalogue${query}`);

  it("any active Hub: search by words and category, public fields only", async () => {
    const { pub, hub } = await eatery({ vertical: "Farm" });
    addMenuItem(hub.erpDb, TENANCY_ID, { name: "Maize, 50 kg", description: "Yellow maize", category: "Grain", priceMinor: 45_000 });
    const all = json(await catalogue(pub.port));
    expect(all).toMatchObject({ hub: { name: "Cafe Rosa" }, total: 3, categories: ["Grain", "Starters"] });
    for (const i of all.items) expect(Object.keys(i).sort()).toEqual(["available", "category", "currency", "description", "itemId", "name", "priceMinor"]);
    expect(json(await catalogue(pub.port, "?q=yellow%20MAIZE")).items.map((i: { name: string }) => i.name)).toEqual(["Maize, 50 kg"]);
    expect(json(await catalogue(pub.port, "?category=Starters")).items.map((i: { name: string }) => i.name)).toEqual(["Tomato soup"]);
    expect(json(await catalogue(pub.port, "?q=nothing")).total).toBe(0);
    // A Farm has a catalogue, but no guest menu and no guest orders.
    expect((await menu(pub.port)).status).toBe(404);
    expect((await order(pub.port, { guestName: "A", guestPhone: "0825550101", lines: [] })).status).toBe(404);
    expect((await call(pub.port, `/catalogue/${TENANCY_ID}?q=maize`)).status).toBe(200);
  });

  it("refuses bad queries and wrong methods; a draft Hub looks like no Hub", async () => {
    const { pub } = await eatery();
    for (const q of ["?q=" + "x".repeat(101), "?category=", "?sort=price", "?q=a&q=b"]) expect((await catalogue(pub.port, q)).status, q).toBe(400);
    expect((await call(pub.port, `/public/v1/hubs/${TENANCY_ID}/catalogue`, { method: "POST" })).status).toBe(405);
    expect((await menu(pub.port)).status).toBe(200);
    expect((await call(pub.port, `/public/v1/hubs/${TENANCY_ID}/menu?x=1`)).status).toBe(400);
    const draft = await eatery({ active: false });
    expect((await catalogue(draft.pub.port)).status).toBe(404);
  });
});

describe("guest order status", () => {
  async function ordered() {
    const s = await eatery();
    const ui = await startUiServer(s.hub, { hubId: TENANCY_ID, userDid: USER, token: TOKEN });
    servers.push(ui);
    const receipt = json(await order(s.pub.port, { guestName: "Ayanda", guestPhone: "0825550101", lines: [{ itemId: s.soup.itemId, quantity: 1 }] })).order;
    const orderId = listSalesOrders(s.hub.erpDb)[0]!.orderId;
    const owner = (path: string, body?: unknown) =>
      call(ui.port, path, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const status = (token: string) => call(s.pub.port, `/public/v1/hubs/${TENANCY_ID}/orders/status/${token}`);
    return { ...s, receipt, orderId, owner, status };
  }

  it("waiting, then accepted by the owner; the guest sees only the reference and the state", async () => {
    const { receipt, orderId, owner, status } = await ordered();
    expect(receipt.statusToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(json(await status(receipt.statusToken))).toEqual({ status: { reference: receipt.reference, state: "waiting", reason: null, decidedAt: null } });
    const accepted = await owner(`/api/guest-orders/${orderId}/accept`);
    expect(json(accepted).guest).toMatchObject({ decision: "accepted", guestName: "Ayanda" });
    const r = await status(receipt.statusToken);
    expect(json(r).status).toMatchObject({ state: "accepted", reason: null, decidedAt: expect.any(String) });
    expect(r.body).not.toMatch(/Ayanda|0825550101|orderId|totalMinor/);
    expect(json(await owner(`/api/guest-orders/${orderId}/decline`, {}))).toEqual({ code: "ALREADY_DECIDED" });
  });

  it("declined with a reason; unknown tokens and wrong methods get nothing", async () => {
    const { receipt, orderId, owner, status, pub } = await ordered();
    expect((await owner(`/api/guest-orders/${orderId}/decline`, { reason: "x".repeat(201) })).status).toBe(400);
    expect(json(await owner(`/api/guest-orders/${orderId}/decline`, { reason: "Kitchen closed early" })).guest).toMatchObject({ decision: "declined" });
    expect(json(await status(receipt.statusToken)).status).toMatchObject({ state: "declined", reason: "Kitchen closed early" });
    expect((await status("another-token-of-good-length")).status).toBe(404);
    expect((await status("%27%20OR%201%3D1")).status).toBe(404);
    expect((await call(pub.port, `/public/v1/hubs/${TENANCY_ID}/orders/status/${receipt.statusToken}`, { method: "POST" })).status).toBe(405);
    expect((await owner("/api/guest-orders/11111111-2222-4333-8444-555555555555/accept")).status).toBe(404);
    expect((await owner(`/api/guest-orders/${orderId}/ship`)).status).toBe(404);
  });

  it("a suspended Hub cannot decide; the status page is closed with it", async () => {
    const { hub, receipt, orderId, owner, status } = await ordered();
    transitionHubStatus(hub.tenancyDb, TENANCY_ID, "suspended");
    expect(json(await owner(`/api/guest-orders/${orderId}/accept`))).toEqual({ code: "HUB_READ_ONLY" });
    expect((await status(receipt.statusToken)).status).toBe(404);
  });
});
