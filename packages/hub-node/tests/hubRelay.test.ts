// A real Hub (startHub) reserves a slot on its Seednode and advertises the /p2p-circuit address.
// The Hub has no listen address of its own, so a client can only reach it through the Seednode.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createPO, savePurchaseOrder, dispatchPurchaseOrder } from "@sapps/erp-domain";
import { purchaseOrders, inboundPurchaseOrders } from "@sapps/erp-domain/db";
import { connect, createEventBus, createNode, generateKeyPair, keyPairSigner, relayAddrs, startNode, stopNode, type P2PCoreConfig } from "@sapps/p2p-core";
import { startSeednode, type Seednode } from "@sapps/seednode";
import { startHub, type Hub } from "../src/index.js";

const PASS = "correct horse battery staple";
const cleanup: string[] = [];
const hubs: Hub[] = [];
const seeds: Seednode[] = [];

afterEach(async () => {
  while (hubs.length) await hubs.pop()!.stop();
  while (seeds.length) await seeds.pop()!.stop();
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sapps-hubrelay-"));
  cleanup.push(d);
  return d;
};
const until = async (check: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
};
const network = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: [], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "client",
  natTimeouts: { stunMs: 300, turnMs: 100, seednodeMs: 5_000 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 60_000,
  dhtQueryTimeoutMs: 500, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

async function boot(hubId: string, vertical: "Farm" | "Manufacturer", seedAddr: string): Promise<Hub> {
  const d = tmp();
  const hub = await startHub({
    hubId, vertical, dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: PASS, createKeyIfMissing: true,
    network: network({ seednodeEndpoints: [seedAddr] }),
  });
  hubs.push(hub);
  return hub;
}

describe("a Hub started with startHub, behind a Seednode", () => {
  it.each(Array.from({ length: 10 }, (_, i) => i + 1))("run %i: the client reaches it by DID through the Seednode and gets a B2B ack", async () => {
    const d = tmp();
    const seed = await startSeednode({
      seednodeId: "seed-1", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: PASS, createKeyIfMissing: true,
      network: network({ listenAddrs: ["/ip4/127.0.0.1/tcp/0"], dhtMode: "server" }),
    });
    seeds.push(seed);
    const seedAddr = seed.addrs.find((a) => a.includes("/tcp/") && a.includes("/p2p/"))!;

    const maker = await boot("maker", "Manufacturer", seedAddr);
    const farm = await boot("farm", "Farm", seedAddr);

    // The Hub holds a slot and lists only circuit addresses: no direct way in.
    const addrs = relayAddrs(maker.node!);
    expect(addrs.length).toBeGreaterThan(0);
    expect(maker.node!.getMultiaddrs().every((a) => a.toString().includes("/p2p-circuit"))).toBe(true);

    // A real signed purchase order crosses the relayed connection and is acknowledged.
    const errors: unknown[] = [];
    farm.bus.on("BusError", (e) => errors.push(e.error));
    const po = createPO({
      id: randomUUID(), hubId: "farm", supplierDid: maker.did, currency: "ZAR", now: new Date("2026-12-01T00:00:00.000Z"),
      lines: [{ id: randomUUID(), sku: "STEEL", description: "Steel bar", quantity: 3, unitPriceMinor: 1_200 }],
    });
    savePurchaseOrder(farm.erpDb, po);
    dispatchPurchaseOrder(farm.erpDb, po.id, { bus: farm.commandBus, fromHubDid: farm.did, vertical: "Farm" });
    maker.bus.on("BusError", (e) => errors.push(e.error));
    await until(() => farm.erpDb.select().from(purchaseOrders).get()?.status === "acknowledged", 15_000);
    expect(errors).toEqual([]);
    expect(maker.erpDb.select().from(inboundPurchaseOrders).all()).toHaveLength(1);
    const relayed = farm.node!.getConnections().filter((c) => c.remotePeer.equals(maker.node!.peerId));
    expect(relayed.length).toBeGreaterThan(0);
    expect(relayed.every((c) => c.remoteAddr.toString().includes("/p2p-circuit"))).toBe(true);

    // The connection path by DID is the Seednode step.
    const clientSigner = keyPairSigner(generateKeyPair());
    const client = await createNode(network({ seednodeEndpoints: [seedAddr] }), { identity: clientSigner });
    try {
      await startNode(client, createEventBus());
      const link = await connect(client, maker.did, network({ seednodeEndpoints: [seedAddr] }), { bus: createEventBus() });
      expect(link?.via).toBe("seednode");
      await link!.stream.close().catch(() => {});
    } finally {
      await stopNode(client);
    }
  }, 60_000);
});
