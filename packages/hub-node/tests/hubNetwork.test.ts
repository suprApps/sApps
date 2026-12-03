// startHub with a libp2p node: the Hub's own key is the node's identity, and B2B traffic goes over real streams.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createPO, savePurchaseOrder, dispatchPurchaseOrder } from "@sapps/erp-domain";
import { inboundPurchaseOrders, purchaseOrders } from "@sapps/erp-domain/db";
import { peerIdFromDid, type P2PCoreConfig } from "@sapps/p2p-core";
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
