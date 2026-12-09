// The Seednode: its seat list, its start-up, its config, and a real Hub buying a block from it.
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  createEventBus, createNode, createSeatAckClient, fetchStatus, StatusError, generateKeyPair, keyPairSigner, signSeatAckRequest, startNode, stopNode,
  type HubNode, type P2PCoreConfig,
} from "@sapps/p2p-core";
import { initSeatRegistry, recordSeatBlock, seatBlocksFor } from "../src/registry.js";
import { startSeednode, SeednodeKeyMissing, type Seednode } from "../src/seednode.js";
import { InvalidSeednodeConfig, loadSeednodeConfig, parseSeednodeArgs, runSeednode } from "../src/run.js";

const PASS = "correct horse battery staple";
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
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sapps-seed-"));
  dirs.push(d);
  return d;
};

const hubKey = () => keyPairSigner(generateKeyPair());
const request = (signer = hubKey(), purchaseId = randomUUID(), hubId = randomUUID()) =>
  signSeatAckRequest(signer, { purchaseId, hubId, requestedAt: new Date().toISOString() });

describe("seat registry", () => {
  it("counts one block per purchase; asking again for the same purchase adds nothing", () => {
    const db = new Database(":memory:");
    initSeatRegistry(db);
    initSeatRegistry(db); // twice is fine
    const hub = hubKey();
    const first = request(hub);
    expect(recordSeatBlock(db, first)).toEqual({ status: "acked", seatBlocksTotal: 1 });
    expect(recordSeatBlock(db, first)).toEqual({ status: "acked", seatBlocksTotal: 1 });
    expect(recordSeatBlock(db, request(hub))).toEqual({ status: "acked", seatBlocksTotal: 2 });
    expect(seatBlocksFor(db, first.hubDid)).toBe(2);
    expect(seatBlocksFor(db, "did:key:z6MkNobody")).toBe(0);
  });

  it("a purchase id another Hub used is refused; rows cannot be changed or deleted", () => {
    const db = new Database(":memory:");
    initSeatRegistry(db);
    const a = request();
    recordSeatBlock(db, a);
    expect(recordSeatBlock(db, { ...request(), purchaseId: a.purchaseId })).toEqual({ status: "rejected", reason: "purchase id already used by another Hub" });
    expect(() => db.prepare("UPDATE seat_grants SET blocks = 1").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM seat_grants").run()).toThrow(/append-only/);
  });
});

describe("startSeednode", () => {
  it("a real Hub buys a block over libp2p; the count and the DID survive a restart", async () => {
    const d = tmp();
    const config = { seednodeId: "seed-1", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: PASS, network: network() };
    await expect(startSeednode(config)).rejects.toBeInstanceOf(SeednodeKeyMissing);
    const seed = await startSeednode({ ...config, createKeyIfMissing: true });
    seeds.push(seed);
    expect(seed.addrs.every((a) => a.includes("/p2p/"))).toBe(true);

    const signer = hubKey();
    const hubNode = await createNode(network(), { identity: signer });
    nodes.push(hubNode);
    await startNode(hubNode, createEventBus());
    const ack = createSeatAckClient(hubNode, signer, { did: seed.did, addrs: seed.addrs });
    await ack({ purchaseId: randomUUID(), hubId: randomUUID(), blocks: 1 }, AbortSignal.timeout(10_000));
    const hubDid = request(signer).hubDid;
    expect(seed.seatBlocksFor(hubDid)).toBe(1);

    const did = seed.did;
    await seeds.pop()!.stop();
    await seed.stop(); // twice is fine
    const again = await startSeednode(config);
    seeds.push(again);
    expect(again.did).toBe(did);
    expect(again.seatBlocksFor(hubDid)).toBe(1);
  });
});

describe("status report", () => {
  it("serves a signed report with role seednode to an allowed DID only", async () => {
    const d = tmp();
    const asker = hubKey();
    const stranger = hubKey();
    const base = { seednodeId: "seed-1", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: PASS, network: network(), createKeyIfMissing: true };
    const seed = await startSeednode({ ...base, statusAllow: [request(asker).hubDid] });
    seeds.push(seed);
    const open = async (signer: ReturnType<typeof hubKey>) => {
      const n = await createNode(network(), { identity: signer });
      nodes.push(n);
      await startNode(n, createEventBus());
      return n;
    };
    const report = await fetchStatus(await open(asker), { did: seed.did, addrs: seed.addrs });
    expect(report).toMatchObject({ did: seed.did, role: "seednode", mode: "online", queue: null, version: "0.1.0" });
    const refused = await fetchStatus(await open(stranger), { did: seed.did, addrs: seed.addrs }).catch((e) => e);
    expect(refused).toBeInstanceOf(StatusError);
    expect((refused as StatusError).code).toBe("refused");
  });
});
describe("run config", () => {
  it("reads a strict config with paths relative to the file, and needs SAPPS_KS_PASS", async () => {
    const d = tmp();
    const file = join(d, "seednode.config.json");
    writeFileSync(file, JSON.stringify({ seednodeId: "seed-1", dataDir: "./data", keystoreDir: "./keys", createKeyIfMissing: true, network: network() }));
    const config = loadSeednodeConfig(file);
    expect(config).toMatchObject({ seednodeId: "seed-1", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), createKeyIfMissing: true });
    await expect(runSeednode(config, {})).rejects.toThrow(/SAPPS_KS_PASS/);
    const seed = await runSeednode(config, { SAPPS_KS_PASS: PASS });
    seeds.push(seed);
    expect(seed.did).toMatch(/^did:key:/);
  });

  it("refuses unreadable, unknown or bad fields, and a missing --config", () => {
    const d = tmp();
    const file = join(d, "bad.json");
    writeFileSync(file, "{nope");
    expect(() => loadSeednodeConfig(file)).toThrow(InvalidSeednodeConfig);
    writeFileSync(file, JSON.stringify({ seednodeId: "seed 1!", dataDir: "d", keystoreDir: "k", network: network() }));
    expect(() => loadSeednodeConfig(file)).toThrow(/seednodeId/);
    writeFileSync(file, JSON.stringify({ seednodeId: "s", dataDir: "d", keystoreDir: "k", network: network(), passphrase: "x" }));
    expect(() => loadSeednodeConfig(file)).toThrow(InvalidSeednodeConfig);
    expect(parseSeednodeArgs(["--", "--config", "a.json"])).toEqual({ configPath: "a.json" });
    expect(() => parseSeednodeArgs([])).toThrow(/usage/);
    expect(() => parseSeednodeArgs(["--config", "--other"])).toThrow(/usage/);
  });
});
