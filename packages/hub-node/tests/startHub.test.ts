// Hub startup: real keystore keys sign custody events and P2P messages; nothing else holds the key.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  createPO, savePurchaseOrder, dispatchPurchaseOrder, dispatchShipment, reportShipmentEvent, queryCustodyChain,
  custodyEventSigningInput, pendingCustodyCount,
} from "@sapps/erp-domain";
import { inboundPurchaseOrders, purchaseOrders, inboundPurchaseOrderLines } from "@sapps/erp-domain/db";
import { hubs as hubsTable, seatPurchaseEvents } from "@sapps/hub-tenancy/db";
import { DispatchReceiveError, isReplayedB2BMessage } from "@sapps/p2p-core";
import { startHub, HubKeyMissing, InvalidHubConfig, verifyCustodySignature, type Hub, type HubConfig } from "../src/index.js";

const PASS = "correct horse battery staple";
const cleanup: string[] = [];
const hubs: Hub[] = [];

afterEach(async () => {
  while (hubs.length) await hubs.pop()!.stop();
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "sapps-hub-"));
  cleanup.push(dir);
  return dir;
};
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** A tiny in-memory network: wire strings go straight to the addressed Hub's receive(). */
function makeNetwork() {
  const online = new Map<string, Hub>();
  const wires: Array<{ to: string; wire: string }> = [];
  const transport: HubConfig["transport"] = async (to, wire) => {
    const peer = online.get(to);
    if (!peer) throw new Error("peer unreachable");
    wires.push({ to, wire });
    peer.receive(wire);
  };
  return { online, wires, transport };
}
type Net = ReturnType<typeof makeNetwork>;

type Dirs = { dataDir: string; keystoreDir: string };
const dirs = (): Dirs => ({ dataDir: join(tmp(), "data"), keystoreDir: join(tmp(), "keys") });

async function boot(net: Net, d: Dirs, over: Partial<HubConfig> = {}): Promise<Hub> {
  const hub = await startHub({
    hubId: "hub-a", vertical: "Farm", ...d, passphrase: PASS, createKeyIfMissing: true, transport: net.transport, ...over,
  });
  hubs.push(hub);
  net.online.set(hub.did, hub);
  return hub;
}

describe("key and identity", () => {
  it("creates the key on first start and keeps the same identity after a restart", async () => {
    const net = makeNetwork();
    const d = dirs();
    const first = await boot(net, d);
    expect(first.did).toMatch(/^did:key:z6Mk/);
    expect(existsSync(join(d.keystoreDir, "hub-a.enc.json"))).toBe(true);
    first.stop();

    const second = await boot(net, d, { createKeyIfMissing: false });
    expect(second.did).toBe(first.did);
  });

  it("two Hubs get different identities", async () => {
    const net = makeNetwork();
    const a = await boot(net, dirs());
    const b = await boot(net, dirs());
    expect(a.did).not.toBe(b.did);
  });

  it("refuses to start without a key unless asked to create one, and creates nothing", async () => {
    const net = makeNetwork();
    const d = dirs();
    await expect(startHub({ hubId: "hub-a", vertical: "Farm", ...d, passphrase: PASS, transport: net.transport })).rejects.toThrow(HubKeyMissing);
    expect(existsSync(d.dataDir)).toBe(false);
  });

  it("a wrong passphrase stops startup before any database is created", async () => {
    const net = makeNetwork();
    const d = dirs();
    (await boot(net, d)).stop();
    const other = dirs();
    await expect(
      startHub({ hubId: "hub-a", vertical: "Farm", dataDir: other.dataDir, keystoreDir: d.keystoreDir, passphrase: "wrong passphrase", transport: net.transport })
    ).rejects.toThrow();
    expect(existsSync(other.dataDir)).toBe(false);
  });

  it("rejects a hub id that could escape the keystore directory", async () => {
    const net = makeNetwork();
    for (const bad of ["../evil", "a/b", "a\\b", "", ".hidden", "x".repeat(65), "a..b"]) {
      await expect(startHub({ hubId: bad, vertical: "Farm", ...dirs(), passphrase: PASS, createKeyIfMissing: true, transport: net.transport })).rejects.toThrow(InvalidHubConfig);
    }
  });

  it("nothing on the Hub object exposes a private key, yet the Hub can sign", async () => {
    const hub = await boot(makeNetwork(), dirs());
    const names: string[] = [];
    // The database handles carry table and column names (such as `agentSecrets`, which holds only
    // ciphertext), not key material. What those tables store is tested in hub-tenancy.
    const seen = new Set<object>([hub.erpDb, hub.tenancyDb]);
    const walk = (o: unknown, depth: number) => {
      if (depth > 3 || o === null || typeof o !== "object" || seen.has(o) || ArrayBuffer.isView(o)) return;
      seen.add(o);
      for (const k of Object.keys(o)) { names.push(k); walk((o as Record<string, unknown>)[k], depth + 1); }
    };
    walk(hub, 0);
    expect(names.filter((n) => /private|secret|passphrase/i.test(n))).toEqual([]);

    const signature = hub.custody.sign("some custody text");
    expect(verifyCustodySignature(hub.did, "some custody text", signature)).toBe(true);
    expect(verifyCustodySignature(hub.did, "other text", signature)).toBe(false);
  });
});

describe("two Hubs with real keys", () => {
  it("custody: the farm's signed events reach the maker, who verifies them against the farm's DID", async () => {
    const net = makeNetwork();
    const farm = await boot(net, dirs(), { hubId: "farm" });
    const maker = await boot(net, dirs(), { hubId: "maker", vertical: "Manufacturer" });
    const shipment = randomUUID();

    dispatchShipment(farm.erpDb, shipment, { toHub: maker.did, location: "Farm gate" }, farm.custody);
    reportShipmentEvent(farm.erpDb, shipment, "in_transit", { toHub: maker.did }, farm.custody);
    await tick();
    reportShipmentEvent(maker.erpDb, shipment, "received", { toHub: maker.did }, maker.custody);
    await tick();

    const atMaker = queryCustodyChain(maker.erpDb, shipment, maker.did);
    expect(atMaker.events.map((e) => [e.sequenceNumber, e.eventKind, e.fromHub])).toEqual([
      [1, "dispatched", farm.did], [2, "in_transit", farm.did], [3, "received", maker.did],
    ]);
    for (const e of atMaker.events) {
      const { signature, ...unsigned } = e;
      expect(verifyCustodySignature(e.fromHub, custodyEventSigningInput(unsigned), signature)).toBe(true);
    }
    expect(queryCustodyChain(farm.erpDb, shipment, farm.did)).toEqual(atMaker); // both ends agree
    expect(pendingCustodyCount(maker.erpDb, shipment)).toBe(0);
  });

  it("purchase order: stored by the supplier, acknowledged back, buyer's PO becomes acknowledged", async () => {
    const net = makeNetwork();
    const farm = await boot(net, dirs(), { hubId: "farm" });
    const maker = await boot(net, dirs(), { hubId: "maker", vertical: "Manufacturer" });
    const errors: unknown[] = [];
    farm.bus.on("BusError", (e) => errors.push(e.error));
    maker.bus.on("BusError", (e) => errors.push(e.error));

    const po = createPO({
      id: randomUUID(), hubId: "farm", supplierDid: maker.did, currency: "ZAR", now: new Date("2026-12-01T00:00:00.000Z"),
      lines: [{ id: randomUUID(), sku: "STEEL", description: "Steel bar", quantity: 3, unitPriceMinor: 1_200 }],
    });
    savePurchaseOrder(farm.erpDb, po);
    dispatchPurchaseOrder(farm.erpDb, po.id, { bus: farm.commandBus, fromHubDid: farm.did, vertical: "Farm" });
    await tick();

    expect(errors).toEqual([]);
    const stored = maker.erpDb.select().from(inboundPurchaseOrders).all();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ buyerDid: farm.did, poId: po.id, supplierDid: maker.did, totalMinor: 3_600 });
    expect(maker.erpDb.select().from(inboundPurchaseOrderLines).all()).toHaveLength(1);
    expect(farm.erpDb.select().from(purchaseOrders).get()!.status).toBe("acknowledged");
  });

  it("a replayed wire message is rejected", async () => {
    const net = makeNetwork();
    const farm = await boot(net, dirs(), { hubId: "farm" });
    const maker = await boot(net, dirs(), { hubId: "maker", vertical: "Manufacturer" });
    dispatchShipment(farm.erpDb, randomUUID(), { toHub: maker.did }, farm.custody);
    await tick();
    const first = net.wires.find((w) => w.to === maker.did)!;
    let error: unknown;
    try { maker.receive(first.wire); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(DispatchReceiveError);
    expect(isReplayedB2BMessage((error as DispatchReceiveError).cause)).toBe(true); // the cause is the replay check
  });
});

describe("tenancy database", () => {
  it("is created and migrated at startup, and survives a restart", async () => {
    const net = makeNetwork();
    const d = dirs();
    const first = await boot(net, d);
    expect(existsSync(join(d.dataDir, "hub.db"))).toBe(true);
    first.tenancyDb.insert(hubsTable).values({
      hubId: "h1", did: first.did, name: "Hub", vertical: "Farm", status: "draft", seatBlocksPurchased: 0,
      createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    }).run();
    expect(first.staleSeatPurchasesFailed).toBe(0);
    first.stop();

    const second = await boot(net, d, { createKeyIfMissing: false });
    expect(second.tenancyDb.select().from(hubsTable).all()).toHaveLength(1); // the row is still there; migrations did not wipe it
  });

  it("fails a seat purchase left pending by the last run, and adds no seats", async () => {
    const net = makeNetwork();
    const d = dirs();
    const first = await boot(net, d);
    first.tenancyDb.insert(hubsTable).values({
      hubId: "h1", did: first.did, name: "Hub", vertical: "Farm", status: "active", seatBlocksPurchased: 1,
      createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    }).run();
    first.tenancyDb.insert(seatPurchaseEvents).values({
      id: "p1", hubId: "h1", blocksAdded: 1, status: "pending", emittedAt: "2026-12-01T00:00:00.000Z",
    }).run();
    first.stop(); // "crash" with the purchase still waiting for the Seednode

    const second = await boot(net, d, { createKeyIfMissing: false });
    expect(second.staleSeatPurchasesFailed).toBe(1);
    expect(second.tenancyDb.select().from(seatPurchaseEvents).get()!.status).toBe("failed");
    expect(second.tenancyDb.select().from(hubsTable).get()!.seatBlocksPurchased).toBe(1); // unchanged
  });

  it("a failed startup leaves nothing half open: after fixing the problem the Hub starts", async () => {
    const net = makeNetwork();
    const d = dirs();
    (await boot(net, d)).stop();
    writeFileSync(join(d.dataDir, "hub.db"), "this is not a database file, it is just text. ".repeat(40));

    await expect(boot(net, d, { createKeyIfMissing: false })).rejects.toThrow();
    rmSync(join(d.dataDir, "hub.db"), { force: true });
    rmSync(join(d.dataDir, "hub.db-wal"), { force: true });
    rmSync(join(d.dataDir, "hub.db-shm"), { force: true });

    const again = await boot(net, d, { createKeyIfMissing: false });
    expect(again.tenancyDb.select().from(hubsTable).all()).toHaveLength(0);
  });
});

describe("addressee check", () => {
  it("a message misrouted to the wrong Hub is refused and changes nothing there", async () => {
    const net = makeNetwork();
    const farm = await boot(net, dirs(), { hubId: "farm" });
    const maker = await boot(net, dirs(), { hubId: "maker", vertical: "Manufacturer" });
    const stranger = await boot(net, dirs(), { hubId: "stranger", vertical: "Reseller" });
    const shipment = randomUUID();

    dispatchShipment(farm.erpDb, shipment, { toHub: maker.did }, farm.custody);
    await tick();
    const wire = net.wires.find((w) => w.to === maker.did)!.wire;

    // The network delivers it to the wrong Hub (or a relay forwards it there).
    let error: unknown;
    try { stranger.receive(wire); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(DispatchReceiveError);
    expect(String(error)).toMatch(/not addressed to this Hub/);
    expect(() => queryCustodyChain(stranger.erpDb, shipment, stranger.did)).toThrow(); // stored nothing

    // The real recipient is unaffected and has the event once.
    expect(queryCustodyChain(maker.erpDb, shipment, maker.did).events).toHaveLength(1);
  });
});

describe("replay protection survives a restart", () => {
  it("a message the maker already accepted is rejected after the maker restarts", async () => {
    const net = makeNetwork();
    const farm = await boot(net, dirs(), { hubId: "farm" });
    const makerDirs = dirs();
    const maker = await boot(net, makerDirs, { hubId: "maker", vertical: "Manufacturer" });
    const shipment = randomUUID();

    dispatchShipment(farm.erpDb, shipment, { toHub: maker.did }, farm.custody);
    await tick();
    const wire = net.wires.find((w) => w.to === maker.did)!.wire;
    expect(queryCustodyChain(maker.erpDb, shipment, maker.did).events).toHaveLength(1);

    maker.stop();
    const makerAgain = await boot(net, makerDirs, { hubId: "maker", vertical: "Manufacturer", createKeyIfMissing: false });
    expect(makerAgain.did).toBe(maker.did);

    let error: unknown;
    try { makerAgain.receive(wire); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(DispatchReceiveError);
    expect(isReplayedB2BMessage((error as DispatchReceiveError).cause)).toBe(true);
  });

  it("refuses a message older than the configured window", async () => {
    const net = makeNetwork();
    const farm = await boot(net, dirs(), { hubId: "farm" });
    const maker = await boot(net, dirs(), { hubId: "maker", vertical: "Manufacturer", replayWindowMs: 50 });
    dispatchShipment(farm.erpDb, randomUUID(), { toHub: maker.did }, farm.custody);
    await tick();
    const wire = net.wires.find((w) => w.to === maker.did)!.wire;

    await tick(120); // the message is now older than the maker's 50 ms window
    expect(() => maker.receive(wire)).toThrow(/older than the replay window/);
  });
});

describe("restart with work waiting", () => {
  it("a message queued while the supplier was offline is delivered after the buyer restarts", async () => {
    const net = makeNetwork();
    const farmDirs = dirs();
    const farm = await boot(net, farmDirs, { hubId: "farm" });
    const maker = await boot(net, dirs(), { hubId: "maker", vertical: "Manufacturer" });
    net.online.delete(maker.did); // supplier unreachable

    const po = createPO({
      id: randomUUID(), hubId: "farm", supplierDid: maker.did, currency: "ZAR", now: new Date("2026-12-01T00:00:00.000Z"),
      lines: [{ id: randomUUID(), sku: "STEEL", description: "Steel bar", quantity: 1, unitPriceMinor: 500 }],
    });
    savePurchaseOrder(farm.erpDb, po);
    dispatchPurchaseOrder(farm.erpDb, po.id, { bus: farm.commandBus, fromHubDid: farm.did, vertical: "Farm" });
    await tick();
    expect(maker.erpDb.select().from(inboundPurchaseOrders).all()).toHaveLength(0); // not delivered yet

    farm.stop(); // the buyer shuts down with the message still in queue.db
    net.online.set(maker.did, maker); // the supplier comes back
    const farmAgain = await boot(net, farmDirs, { hubId: "farm", createKeyIfMissing: false });
    expect(farmAgain.did).toBe(farm.did);
    expect(farmAgain.erpDb.select().from(purchaseOrders).get()!.status).toBe("pending"); // ERP data survived

    const result = await farmAgain.drainNow();
    await tick();

    expect(result.delivered).toBe(1);
    expect(maker.erpDb.select().from(inboundPurchaseOrders).all()).toHaveLength(1);
    expect(farmAgain.erpDb.select().from(purchaseOrders).get()!.status).toBe("acknowledged");
  });
});

describe("stop", () => {
  it("stops listening for send requests and closes the databases; stopping twice is harmless", async () => {
    const net = makeNetwork();
    const farm = await boot(net, dirs(), { hubId: "farm" });
    const maker = await boot(net, dirs(), { hubId: "maker" });
    farm.stop();
    farm.stop();
    const before = net.wires.length;
    farm.bus.emit("B2BSendRequested", { toHubDID: maker.did, message: {} as never });
    await tick();
    expect(net.wires.length).toBe(before);
    expect(() => farm.erpDb.select().from(purchaseOrders).all()).toThrow();
  });
});
