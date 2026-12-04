// TASK-P2P-040: createP2PCore assembles the node, transport, queue, replay guard and bus.
import { describe, it, expect, afterEach } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createP2PCore, InvalidP2PCoreOptions, type P2PCore } from "../src/core.js";
import type { P2PCoreConfig } from "../src/config.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "../src/identity/did.js";
import { pendingCount } from "../src/messaging/outboundQueue.js";
import { putBlock, getBlock } from "../src/storage/helia.js";
import type { B2BTransaction } from "@sapps/shared-schemas";
import * as api from "../src/index.js";

const config = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"],
  bootstrapPeers: [],
  iceServers: [],
  seednodeEndpoints: [],
  dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 },
  bootstrapTimeoutMs: 300,
  reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000,
  peerCacheTTLHours: 72,
  outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});
const until = async (check: () => boolean, ms = 8_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
};

const cores: P2PCore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(cores.splice(0).map((c) => c.stop()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function core(over: Partial<Parameters<typeof createP2PCore>[0]> = {}) {
  const signer = keyPairSigner(generateKeyPair());
  const db = new Database(":memory:");
  const c = await createP2PCore({ signer, db, network: config(), ...over });
  cores.push(c);
  return { c, db, signer };
}
const tx = (fromDid: string, toDid: string): B2BTransaction => ({
  "@context": "https://sApps.io/vocab/v1", type: "B2BTransaction", transactionId: randomUUID(), fromHub: fromDid, toHub: toDid,
  vertical: "Farm", module: "P2P", payload: { n: 1 }, signedBy: `${fromDid}#${fromDid.slice("did:key:".length)}`, timestamp: new Date().toISOString(),
});

describe("createP2PCore", () => {
  it("returns { node, did, helia, bus, dispatch } and is exported from the package", async () => {
    expect(typeof api.createP2PCore).toBe("function");
    const { c, signer } = await core();
    expect(c.did).toBe(publicKeyToDID(signer.publicKey));
    expect(c.node).not.toBeNull();
    expect(c.helia).toBeNull();
    expect(typeof c.dispatch.send).toBe("function");
    expect(c.networkMode).toBeNull();
  });

  it("nothing listens until start(); with no peers the Hub is an island", async () => {
    const { c } = await core();
    expect(c.node!.status).not.toBe("started");
    expect(await c.start()).toBe("island");
    expect(c.networkMode).toBe("island");
    expect(c.node!.getMultiaddrs().length).toBeGreaterThan(0);
    expect(await c.start()).toBe("island"); // second call does nothing
  });

  it("two cores deliver a signed message over libp2p, and the receiver puts it on its bus", async () => {
    const b = await core();
    await b.c.start();
    const a = await core({ network: config({ bootstrapPeers: b.c.node!.getMultiaddrs().map(String) }) });
    const received: unknown[] = [];
    b.c.bus.on("B2BMessageReceived", (e) => received.push(e));
    expect(await a.c.start()).toBe("online");
    expect(await a.c.dispatch.send(b.c.did, tx(a.c.did, b.c.did))).toEqual({ delivered: true });
    await until(() => received.length === 1);
  });

  it("a send nobody can take is queued, not lost", async () => {
    const a = await core();
    await a.c.start();
    const nobody = publicKeyToDID(keyPairSigner(generateKeyPair()).publicKey);
    const r = await a.c.dispatch.send(nobody, tx(a.c.did, nobody));
    expect(r.delivered).toBe(false);
    expect(pendingCount(a.db)).toBe(1);
  });

  it("a custom transport: no node, start() gives null, messages go through the function", async () => {
    const sent: string[] = [];
    const { c } = await core({ network: undefined, transport: async (_to, json) => void sent.push(json) });
    expect(c.node).toBeNull();
    expect(await c.start()).toBeNull();
    const to = publicKeyToDID(keyPairSigner(generateKeyPair()).publicKey);
    expect(await c.dispatch.send(to, tx(c.did, to))).toEqual({ delivered: true });
    expect(sent).toHaveLength(1);
  });

  it("receive verifies, puts the message on the bus, and refuses a replay", async () => {
    const other = await core({ network: undefined, transport: async () => {} });
    const sent: string[] = [];
    const me = await core({ network: undefined, transport: async () => {} });
    const sender = await core({ network: undefined, transport: async (_to, json) => void sent.push(json) });
    await sender.c.dispatch.send(me.c.did, tx(sender.c.did, me.c.did));
    const got: unknown[] = [];
    me.c.bus.on("B2BMessageReceived", (e) => got.push(e));
    me.c.dispatch.receive(sent[0]!);
    expect(got).toHaveLength(1);
    expect(() => me.c.dispatch.receive(sent[0]!)).toThrow();
    expect(() => other.c.dispatch.receive(sent[0]!)).toThrow(); // addressed to someone else
  });

  it("opens Helia storage when asked, and closes it on stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sapps-core-"));
    dirs.push(dir);
    const { c } = await core({ network: undefined, transport: async () => {}, storage: { env: "node", basePath: dir } });
    const cid = await putBlock(c.helia!, new TextEncoder().encode("hello"));
    expect(new TextDecoder().decode(await getBlock(c.helia!, cid))).toBe("hello");
  });

  it("refuses bad options", async () => {
    const signer = keyPairSigner(generateKeyPair());
    const db = new Database(":memory:");
    await expect(createP2PCore({ signer, db })).rejects.toThrow(InvalidP2PCoreOptions);
    await expect(createP2PCore({ signer, db, network: config(), transport: async () => {} })).rejects.toThrow(InvalidP2PCoreOptions);
    await expect(createP2PCore({ signer: {} as never, db, transport: async () => {} })).rejects.toThrow(/signer/);
  });

  it("stop() is safe twice, and a stopped core cannot start", async () => {
    const { c } = await core();
    await c.start();
    await c.stop();
    await c.stop();
    expect(c.node!.status).toBe("stopped");
    await expect(c.start()).rejects.toThrow(InvalidP2PCoreOptions);
  });
});
