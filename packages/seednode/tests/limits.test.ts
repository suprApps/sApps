// Flood test for the Seednode: seat grants are capped per Hub DID, in total and by rate, and a polite Hub is still served.
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  createEventBus, createNode, createSeatAckClient, generateKeyPair, keyPairSigner, publicKeyToDID, signSeatAckRequest, startNode, stopNode,
  type HubNode, type P2PCoreConfig,
} from "@sapps/p2p-core";
import { globalGrantAdmit, initSeatRegistry, InvalidSeatLimits, parseSeatLimits, recordSeatBlock } from "../src/registry.js";
import { startSeednode, type Seednode, type SeednodeConfig } from "../src/seednode.js";

const network = (): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});

const dirs: string[] = [];
const seeds: Seednode[] = [];
const nodes: HubNode[] = [];
afterEach(async () => {
  while (seeds.length) await seeds.pop()!.stop();
  while (nodes.length) await stopNode(nodes.pop()!);
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const hubKey = () => keyPairSigner(generateKeyPair());
const request = (signer = hubKey()) => signSeatAckRequest(signer, { purchaseId: randomUUID(), hubId: randomUUID(), requestedAt: new Date().toISOString() });

async function seednode(extra: Partial<SeednodeConfig> = {}): Promise<Seednode> {
  const d = mkdtempSync(join(tmpdir(), "sapps-seed-limits-"));
  dirs.push(d);
  const seed = await startSeednode({
    seednodeId: "seed-1", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: "correct horse battery staple",
    createKeyIfMissing: true, network: network(), limits: { inboundConnectionThreshold: 10_000, maxIncomingPendingConnections: 1_000 }, ...extra,
  });
  seeds.push(seed);
  return seed;
}

async function hub(seed: Seednode) {
  const signer = hubKey();
  const node = await createNode(network(), { identity: signer });
  nodes.push(node);
  await startNode(node, createEventBus());
  const ack = createSeatAckClient(node, signer, { did: seed.did, addrs: seed.addrs });
  return { did: publicKeyToDID(signer.publicKey), buy: () => ack({ purchaseId: randomUUID(), hubId: randomUUID(), blocks: 1 }, AbortSignal.timeout(5_000)) };
}

describe("seat limits config", () => {
  it("has safe defaults and refuses values out of range", () => {
    expect(parseSeatLimits()).toEqual({ maxSeatsPerHub: 100, maxSeatsTotal: 100_000, globalGrantBurst: 20, globalGrantsPerSec: 5 });
    for (const bad of [{ maxSeatsPerHub: 0 }, { maxSeatsTotal: -1 }, { globalGrantBurst: 0 }, { globalGrantsPerSec: 0 }, { nope: 1 }]) {
      expect(() => parseSeatLimits(bad)).toThrow(InvalidSeatLimits);
    }
  });
});

describe("seat registry caps", () => {
  const rows = (db: Database.Database) => (db.prepare("SELECT count(*) AS n FROM seat_grants").get() as { n: number }).n;

  it("one DID asking for many seats stops at maxSeatsPerHub, and no row is added past it", () => {
    const db = new Database(":memory:");
    initSeatRegistry(db);
    const limits = parseSeatLimits({ maxSeatsPerHub: 3 });
    const flooder = hubKey();
    const results = Array.from({ length: 50 }, () => recordSeatBlock(db, request(flooder), new Date(), limits));
    expect(results.filter((r) => r.status === "acked")).toHaveLength(3);
    expect(results.filter((r) => r.status === "rejected").every((r) => r.status === "rejected" && r.reason === "seat limit reached")).toBe(true);
    expect(db.prepare("SELECT count(*) AS n FROM seat_grants WHERE hub_did = ?").get(request(flooder).hubDid)).toEqual({ n: 3 });
    expect(recordSeatBlock(db, request(hubKey()), new Date(), limits).status).toBe("acked"); // another Hub is not affected
  });

  it("asking again for a purchase the Hub already holds still works at the cap, and adds nothing", () => {
    const db = new Database(":memory:");
    initSeatRegistry(db);
    const limits = parseSeatLimits({ maxSeatsPerHub: 1 });
    const hub = hubKey();
    const first = request(hub);
    expect(recordSeatBlock(db, first, new Date(), limits)).toEqual({ status: "acked", seatBlocksTotal: 1 });
    expect(recordSeatBlock(db, first, new Date(), limits)).toEqual({ status: "acked", seatBlocksTotal: 1 });
    expect(rows(db)).toBe(1);
  });

  it("many new keys stop at maxSeatsTotal", () => {
    const db = new Database(":memory:");
    initSeatRegistry(db);
    const limits = parseSeatLimits({ maxSeatsTotal: 10 });
    for (let i = 0; i < 100; i++) recordSeatBlock(db, request(), new Date(), limits);
    expect(rows(db)).toBe(10);
  });

  it("the table stays append-only: the caps add no delete", () => {
    const db = new Database(":memory:");
    initSeatRegistry(db);
    recordSeatBlock(db, request());
    expect(() => db.exec("DELETE FROM seat_grants")).toThrow(/append-only/);
  });

  it("the all-Hubs grant rate follows its (fake) clock", () => {
    let t = 0;
    const admit = globalGrantAdmit(parseSeatLimits({ globalGrantBurst: 2, globalGrantsPerSec: 1 }), () => t);
    expect([admit(), admit(), admit()]).toEqual([true, true, false]);
    t += 1_000;
    expect([admit(), admit()]).toEqual([true, false]);
  });
});

describe("Seednode flood", () => {
  it("one Hub flooding seat requests gets at most its cap in rows; a second Hub is served within 1 s", async () => {
    const seed = await seednode({ seats: { maxSeatsPerHub: 2 } });
    const flooder = await hub(seed);
    const polite = await hub(seed);
    const flood = Promise.allSettled(Array.from({ length: 12 }, () => flooder.buy())); // in flight while the polite Hub asks
    const started = Date.now();
    await expect(polite.buy()).resolves.toBeUndefined();
    const took = Date.now() - started;
    await flood;
    expect(seed.seatBlocksFor(flooder.did)).toBeLessThanOrEqual(2);
    expect(took).toBeLessThan(1_000);
    expect(seed.seatBlocksFor(polite.did)).toBe(1);
    expect(seed.seatBlocksFor(flooder.did)).toBeLessThanOrEqual(2);
  });

  it("many new Hubs together stay under the global grant rate", async () => {
    const seed = await seednode({ seats: { globalGrantBurst: 3, globalGrantsPerSec: 0.01 } });
    const hubs = await Promise.all(Array.from({ length: 8 }, () => hub(seed)));
    await Promise.allSettled(hubs.map((h) => h.buy()));
    const granted = hubs.filter((h) => seed.seatBlocksFor(h.did) > 0).length;
    expect(granted).toBe(3);
  });
});
