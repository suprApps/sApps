// startHub with a libp2p node: the Hub's own key is the node's identity, and B2B traffic goes over real streams.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createPO, savePurchaseOrder, dispatchPurchaseOrder } from "@sapps/erp-domain";
import { createHub, transitionHubStatus } from "@sapps/hub-tenancy";
import { inboundPurchaseOrders, purchaseOrders } from "@sapps/erp-domain/db";
import { peerIdFromDid, findPeer, type P2PCoreConfig } from "@sapps/p2p-core";
import { startHub, InvalidHubConfig, type Hub, type HubConfig } from "../src/index.js";

const PASS = "correct horse battery staple";
const cleanup: string[] = [];
const hubs: Hub[] = [];

afterEach(async () => {
  while (hubs.length) await hubs.pop()!.stop();
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "sapps-hubnet-"));
  cleanup.push(dir);
  return dir;
};
const until = async (check: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const network = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"],
  bootstrapPeers: [],
  iceServers: [],
  seednodeEndpoints: [],
  dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 },
  bootstrapTimeoutMs: 400,
  reconnectIntervalMs: 200,
  dhtQueryTimeoutMs: 500,
  peerCacheTTLHours: 72,
  outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

const dirs = () => ({ dataDir: join(tmp(), "data"), keystoreDir: join(tmp(), "keys") });
type Dirs = ReturnType<typeof dirs>;

async function boot(d: Dirs, over: Partial<HubConfig> & { net?: Partial<P2PCoreConfig> } = {}): Promise<Hub> {
  const { net, ...rest } = over;
  const hub = await startHub({
    hubId: "hub-a", vertical: "Farm", ...d, passphrase: PASS, createKeyIfMissing: true, network: network(net), ...rest,
  });
  hubs.push(hub);
  return hub;
}
const addrOf = (hub: Hub) => hub.node!.getMultiaddrs().map(String).find((a) => a.includes("127.0.0.1"))!;

const newPO = (farm: Hub, maker: Hub) => {
  const po = createPO({
    id: randomUUID(), hubId: "farm", supplierDid: maker.did, currency: "ZAR", now: new Date("2026-12-01T00:00:00.000Z"),
    lines: [{ id: randomUUID(), sku: "STEEL", description: "Steel bar", quantity: 3, unitPriceMinor: 1_200 }],
  });
  savePurchaseOrder(farm.erpDb, po);
  return po;
};

describe("configuration", () => {
  it("needs exactly one of `network` and `transport`, and creates nothing when it is wrong", async () => {
    const d = dirs();
    const base = { hubId: "hub-a", vertical: "Farm" as const, ...d, passphrase: PASS, createKeyIfMissing: true };
    await expect(startHub(base)).rejects.toThrow(InvalidHubConfig);
    await expect(startHub({ ...base, network: network(), transport: async () => {} })).rejects.toThrow(/exactly one/);
    expect(existsSync(d.dataDir)).toBe(false);
    expect(existsSync(d.keystoreDir)).toBe(false);
  });
});

describe("the Hub's node", () => {
  it("is the Hub: same key, so the PeerId matches the Hub's did:key", async () => {
    const hub = await boot(dirs());
    expect(hub.node).not.toBeNull();
    expect(peerIdFromDid(hub.did)).toBe(hub.node!.peerId.toString());
    expect(hub.node!.status).toBe("started");
    expect(hub.node!.getMultiaddrs().length).toBeGreaterThan(0);
  });

  it("alone, it starts in island mode and the Hub still works", async () => {
    const hub = await boot(dirs());
    expect(hub.networkMode).toBe("island");
    expect(hub.erpDb.select().from(purchaseOrders).all()).toEqual([]); // local ERP is usable
  });

  it("with a bootstrap peer that is up, it starts online", async () => {
    const maker = await boot(dirs(), { hubId: "maker", vertical: "Manufacturer" });
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(maker)] } });
    expect(farm.networkMode).toBe("online");
    expect(farm.node!.getConnections(maker.node!.peerId).length).toBeGreaterThan(0);
  });

  it("the same identity comes back after a restart, with the same PeerId", async () => {
    const d = dirs();
    const first = await boot(d);
    const did = first.did;
    await first.stop();
    hubs.length = 0;
    const second = await boot(d, { createKeyIfMissing: false });
    expect(second.did).toBe(did);
    expect(second.node!.peerId.toString()).toBe(peerIdFromDid(did));
  });

  it("a Hub with a plain transport has no node and says so", async () => {
    const hub = await startHub({ hubId: "plain", vertical: "Farm", ...dirs(), passphrase: PASS, createKeyIfMissing: true, transport: async () => {} });
    hubs.push(hub);
    expect(hub.node).toBeNull();
    expect(hub.networkMode).toBeNull();
  });
});

describe("two Hubs over libp2p", () => {
  it("a purchase order crosses the network, is stored by the supplier, and is acknowledged back", async () => {
    const maker = await boot(dirs(), { hubId: "maker", vertical: "Manufacturer" });
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(maker)] } });
    const errors: unknown[] = [];
    farm.bus.on("BusError", (e) => errors.push(e.error));
    maker.bus.on("BusError", (e) => errors.push(e.error));

    const po = newPO(farm, maker);
    dispatchPurchaseOrder(farm.erpDb, po.id, { bus: farm.commandBus, fromHubDid: farm.did, vertical: "Farm" });

    await until(() => farm.erpDb.select().from(purchaseOrders).get()?.status === "acknowledged");
    expect(errors).toEqual([]);
    const stored = maker.erpDb.select().from(inboundPurchaseOrders).all();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ buyerDid: farm.did, poId: po.id, supplierDid: maker.did, totalMinor: 3_600 });
  });
});

describe("a peer that was away", () => {
  it("a message sent while the supplier is down is queued, then delivered when it returns", async () => {
    const makerDirs = dirs();
    const first = await boot(makerDirs, { hubId: "maker", vertical: "Manufacturer" });
    const makerAddr = addrOf(first);
    const makerDid = first.did;
    await first.stop();
    hubs.length = 0;

    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [makerAddr] } });
    expect(farm.networkMode).toBe("island");

    const po = createPO({
      id: randomUUID(), hubId: "farm", supplierDid: makerDid, currency: "ZAR", now: new Date("2026-12-01T00:00:00.000Z"),
      lines: [{ id: randomUUID(), sku: "STEEL", description: "Steel bar", quantity: 1, unitPriceMinor: 500 }],
    });
    savePurchaseOrder(farm.erpDb, po);
    dispatchPurchaseOrder(farm.erpDb, po.id, { bus: farm.commandBus, fromHubDid: farm.did, vertical: "Farm" });
    await sleep(500);
    expect(farm.erpDb.select().from(purchaseOrders).get()!.status).not.toBe("acknowledged"); // still waiting

    // The supplier comes back on the same address, with the same key.
    const listenAt = makerAddr.replace(/\/p2p\/.*$/, "");
    const maker = await boot(makerDirs, { hubId: "maker", vertical: "Manufacturer", createKeyIfMissing: false, net: { listenAddrs: [listenAt] } });
    expect(maker.did).toBe(makerDid);

    await until(() => maker.erpDb.select().from(inboundPurchaseOrders).all().length === 1, 15_000);
    await until(() => farm.erpDb.select().from(purchaseOrders).get()?.status === "acknowledged", 15_000);
  });
});

describe("shutdown", () => {
  it("stop() stops the node, and calling it twice is harmless", async () => {
    const hub = await boot(dirs());
    const node = hub.node!;
    await hub.stop();
    await hub.stop();
    hubs.length = 0;
    expect(node.status).toBe("stopped");
  });

  it("a Hub that fails to start leaves no node running and no database open", async () => {
    const d = dirs();
    // A listen address that cannot be bound makes node start fail after the databases are open.
    await expect(boot(d, { net: { listenAddrs: ["/ip4/203.0.113.1/tcp/1"] } })).rejects.toThrow();
    rmSync(d.dataDir, { recursive: true, force: true }); // would fail on Windows if a database were still open
    expect(existsSync(d.dataDir)).toBe(false);
  });
});

describe("announcing on the DHT: what is said comes from the tenancy record", () => {
  type Announce = NonNullable<HubConfig["announce"]>;
  const lookup = (from: Hub, did: string) => findPeer(from.node!, did, { timeoutMs: 1_500 });

  /** A maker whose tenancy id is known up front, so `announce.hubId` can be set before provisioning. */
  async function maker(over: Partial<Announce> = {}, vertical: Hub["vertical"] = "Manufacturer") {
    const hubId = randomUUID();
    const hub = await boot(dirs(), { hubId: "maker", vertical, announce: { hubId, intervalMs: 200, ...over } });
    return { hub, hubId };
  }
  /** Both sides see the connection, so a run on the maker has a peer to publish to. */
  const linked = (a: Hub, b: Hub) => until(() => a.node!.getConnections(b.node!.peerId).length > 0 && b.node!.getConnections(a.node!.peerId).length > 0);
  const withId = (hub: Hub, hubId: string, name: string, status: "draft" | "active" | "suspended" | "terminated", did = hub.did, vertical: Hub["vertical"] = hub.vertical) => {
    const record = createHub(hub.tenancyDb, { name, vertical }, { issueDid: () => ({ did }) });
    // The record is created with a generated id; point it at the id the Hub was configured with.
    hub.tenancyDb.$client.prepare("UPDATE hubs SET hub_id = ? WHERE hub_id = ?").run(hubId, record.hubId);
    const path = { draft: [], active: ["active"], suspended: ["active", "suspended"], terminated: ["active", "terminated"] }[status] as Array<"active" | "suspended" | "terminated">;
    for (const next of path) transitionHubStatus(hub.tenancyDb, hubId, next);
  };
  it("`announce` needs a network, a valid hub id and a sensible interval, and a bad config creates nothing", async () => {
    const d = dirs();
    const base = { hubId: "hub-a", vertical: "Farm" as const, ...d, passphrase: PASS, createKeyIfMissing: true };
    await expect(startHub({ ...base, transport: async () => {}, announce: { hubId: randomUUID() } })).rejects.toThrow(/needs `network`/);
    await expect(startHub({ ...base, network: network(), announce: { hubId: "not-a-uuid" } })).rejects.toThrow(InvalidHubConfig);
    await expect(startHub({ ...base, network: network(), announce: { hubId: randomUUID(), intervalMs: 5 } })).rejects.toThrow(/intervalMs/);
    expect(existsSync(d.dataDir)).toBe(false);
    expect(existsSync(d.keystoreDir)).toBe(false);
  });

  it("no record yet, or a draft record: nothing is announced and nothing goes wrong", async () => {
    const m = await maker();
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(m.hub)] } });
    const errors: unknown[] = [];
    m.hub.bus.on("BusError", (e) => errors.push(e.error));
    await sleep(800);
    expect(await lookup(farm, m.hub.did)).toBeNull(); // not provisioned

    withId(m.hub, m.hubId, "Steel Works", "draft");
    await sleep(800);
    expect(await lookup(farm, m.hub.did)).toBeNull(); // draft: no routing, no announcement
    expect(errors).toEqual([]);
  });

  it("once the Hub is active, other Hubs find name, vertical and capabilities from the record and the vertical's rule pack", async () => {
    const m = await maker();
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(m.hub)] } });
    withId(m.hub, m.hubId, "Steel Works", "active");

    let rec = null as Awaited<ReturnType<typeof lookup>>;
    await until(async () => (rec = await lookup(farm, m.hub.did)) !== null, 12_000);
    expect(rec).toMatchObject({ hubId: m.hubId, did: m.hub.did, vertical: "Manufacturer", name: "Steel Works", status: "active" });
    expect([...rec!.capabilities].sort()).toEqual(["BOM", "O2C", "P2I", "P2P", "SupplyChain"]);
    expect(Object.keys(rec!).sort()).toEqual(["capabilities", "did", "hubId", "name", "publicEndpoints", "publishedAt", "signature", "signedBy", "status", "vertical"]);
  });

  it("capabilities follow the vertical: a reseller has no plan-to-inventory and no BOM", async () => {
    const m = await maker({}, "Reseller");
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(m.hub)] } });
    withId(m.hub, m.hubId, "Corner Shop", "active");
    let rec = null as Awaited<ReturnType<typeof lookup>>;
    await until(async () => (rec = await lookup(farm, m.hub.did)) !== null, 12_000);
    expect([...rec!.capabilities].sort()).toEqual(["O2C", "P2P", "SupplyChain"]);
  });

  it("suspending the Hub changes the announced status, as soon as presence runs", async () => {
    const m = await maker({ intervalMs: 60_000 }); // slow timer: only an explicit run() announces
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(m.hub)] } });
    withId(m.hub, m.hubId, "Steel Works", "active");
    await until(async () => { await m.hub.presence!.run(); return (await lookup(farm, m.hub.did))?.status === "active"; }, 12_000);

    transitionHubStatus(m.hub.tenancyDb, m.hubId, "suspended");
    await until(async () => { await m.hub.presence!.run(); return (await lookup(farm, m.hub.did))?.status === "suspended"; }, 12_000);

    transitionHubStatus(m.hub.tenancyDb, m.hubId, "active"); // resolved
    await until(async () => { await m.hub.presence!.run(); return (await lookup(farm, m.hub.did))?.status === "active"; }, 12_000);
  });

  it("a terminated Hub is withdrawn: one last record says suspended, and nothing newer follows", async () => {
    const m = await maker({ intervalMs: 60_000 });
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(m.hub)] } });
    withId(m.hub, m.hubId, "Steel Works", "active");
    await until(async () => { await m.hub.presence!.run(); return (await lookup(farm, m.hub.did))?.status === "active"; }, 12_000);

    transitionHubStatus(m.hub.tenancyDb, m.hubId, "terminated");
    await until(async () => { await m.hub.presence!.run(); return (await lookup(farm, m.hub.did))?.status === "suspended"; }, 12_000);
    const at = (await lookup(farm, m.hub.did))!.publishedAt;
    await m.hub.presence!.run();
    await m.hub.presence!.run();
    expect((await lookup(farm, m.hub.did))!.publishedAt).toBe(at); // withdrawn once, not repeatedly
  });

  it("a record that belongs to another DID is never announced, and the Hub says why", async () => {
    const m = await maker();
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(m.hub)] } });
    const errors: Error[] = [];
    m.hub.bus.on("BusError", (e) => errors.push(e.error as Error));
    withId(m.hub, m.hubId, "Impostor", "active", "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK");
    await sleep(900);
    expect(await lookup(farm, m.hub.did)).toBeNull();
    expect(errors.some((e) => /does not match/.test(e.message))).toBe(true);
  });

  it("a record whose vertical differs from the Hub's configured vertical is never announced", async () => {
    const m = await maker({}, "Manufacturer");
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(m.hub)] } });
    withId(m.hub, m.hubId, "Wrong Vertical", "active", m.hub.did, "Farm");
    await sleep(900);
    expect(await lookup(farm, m.hub.did)).toBeNull();
  });

  it("the configured public address replaces the node's own", async () => {
    const m = await maker({ publicEndpoints: ["/dns4/maker.example.test/tcp/443/wss"] });
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(m.hub)] } });
    withId(m.hub, m.hubId, "Steel Works", "active");
    await until(async () => (await lookup(farm, m.hub.did))?.publicEndpoints[0] === "/dns4/maker.example.test/tcp/443/wss", 12_000);
  });

  it("a status change made through tenancy is announced at once: no manual run(), and the timer is far too slow to be the cause", async () => {
    const m = await maker({ intervalMs: 3_600_000 });
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(m.hub)] } });
    await linked(m.hub, farm);
    withId(m.hub, m.hubId, "Steel Works", "active"); // draft to active fires the announcement
    await until(async () => (await lookup(farm, m.hub.did))?.status === "active", 12_000);

    transitionHubStatus(m.hub.tenancyDb, m.hubId, "suspended");
    await until(async () => (await lookup(farm, m.hub.did))?.status === "suspended", 12_000);

    transitionHubStatus(m.hub.tenancyDb, m.hubId, "active");
    await until(async () => (await lookup(farm, m.hub.did))?.status === "active", 12_000);

    transitionHubStatus(m.hub.tenancyDb, m.hubId, "terminated"); // withdrawn with one last "suspended" record
    await until(async () => (await lookup(farm, m.hub.did))?.status === "suspended", 12_000);
  });

  it("a change to some other Hub record in the same database does not trigger an announcement", async () => {
    const m = await maker({ intervalMs: 3_600_000 });
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(m.hub)] } });
    await linked(m.hub, farm);
    withId(m.hub, m.hubId, "Steel Works", "active");
    await until(async () => (await lookup(farm, m.hub.did)) !== null, 12_000);
    const at = (await lookup(farm, m.hub.did))!.publishedAt;

    const other = createHub(m.hub.tenancyDb, { name: "Unrelated", vertical: "Farm" }, { issueDid: () => ({ did: "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK" }) });
    transitionHubStatus(m.hub.tenancyDb, other.hubId, "active");
    await sleep(800);
    expect((await lookup(farm, m.hub.did))!.publishedAt).toBe(at);
  });

  it("a Hub with no `announce` is not published", async () => {
    const quiet = await boot(dirs(), { hubId: "quiet" });
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(quiet)] } });
    expect(quiet.presence).toBeNull();
    await sleep(800);
    expect(await lookup(farm, quiet.did)).toBeNull();
  });

  it("a Hub remembers the Hubs it meets: restarted with a dead bootstrap peer, it comes back online from its cache", async () => {
    const m = await maker();
    withId(m.hub, m.hubId, "Steel Works", "active");
    const farmDirs = dirs();
    // The farm is configured to announce (it has no tenancy record, so it publishes nothing), which also runs its peer cache refresh.
    const farm = await boot(farmDirs, { hubId: "farm", net: { bootstrapPeers: [addrOf(m.hub)] }, announce: { hubId: randomUUID(), intervalMs: 200 } });
    expect(farm.networkMode).toBe("online");
    await until(async () => (await farm.presence!.refreshNow()) >= 1, 12_000); // learned the maker's record
    await farm.stop();
    hubs.splice(hubs.indexOf(farm), 1);

    const dead = "/ip4/127.0.0.1/tcp/1/p2p/12D3KooWGzxzKZYveHXtpG6AsrUJBcWxHBFS2HsEoGTxrMLvKXtf";
    const again = await boot(farmDirs, { hubId: "farm", createKeyIfMissing: false, net: { bootstrapPeers: [dead] } });
    expect(again.did).toBe(farm.did);
    expect(again.networkMode).toBe("online"); // reached through the cache, not the bootstrap list
    expect(again.node!.getConnections(m.hub.node!.peerId).length).toBeGreaterThan(0);
  });

  it("stop() stops announcing", async () => {
    const m = await maker();
    const farm = await boot(dirs(), { hubId: "farm", net: { bootstrapPeers: [addrOf(m.hub)] } });
    withId(m.hub, m.hubId, "Steel Works", "active");
    await until(async () => (await lookup(farm, m.hub.did)) !== null, 12_000);
    const at = (await lookup(farm, m.hub.did))!.publishedAt;
    await m.hub.stop();
    hubs.splice(hubs.indexOf(m.hub), 1);
    await sleep(800);
    expect((await lookup(farm, m.hub.did))?.publishedAt ?? at).toBe(at);
  });
});
