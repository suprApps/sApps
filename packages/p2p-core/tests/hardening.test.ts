// TASK-P2P-041: P2P Core security checklist and LAN performance baselines, run on every PR.
import { describe, it, expect, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { inspect } from "node:util";
import { ed25519 } from "@noble/curves/ed25519";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { createP2PCore, type P2PCore } from "../src/core.js";
import type { P2PCoreConfig } from "../src/config.js";
import { createKey, loadKey } from "../src/identity/keystore.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID, signPayloadWith } from "../src/identity/did.js";
import { validateB2BMessage } from "../src/messaging/schema.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { announcePeer, findPeer, signHubPeerRecord } from "../src/network/discovery.js";
import { createEventBus } from "../src/messaging/bus.js";
import { initHelia, closeHelia } from "../src/storage/helia.js";
import { initBlockClasses, putClassifiedBlock, serveBlock, UnauthorizedBlockRequest } from "../src/storage/blockPolicy.js";
import type { B2BTransaction } from "@sapps/shared-schemas";

const SRC = path.resolve(__dirname, "../src");
const config = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});
const until = async (check: () => boolean | Promise<boolean>, ms = 8_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const tx = (fromDid: string, toDid: string, payload: unknown = { n: 1 }): B2BTransaction => ({
  "@context": "https://sApps.io/vocab/v1", type: "B2BTransaction", transactionId: randomUUID(), fromHub: fromDid, toHub: toDid,
  vertical: "Farm", module: "P2P", payload, signedBy: `${fromDid}#${fromDid.slice("did:key:".length)}`, timestamp: new Date().toISOString(),
} as B2BTransaction);

const cores: P2PCore[] = [];
const nodes: HubNode[] = [];
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cores.splice(0).map((c) => c.stop()));
  await Promise.all(nodes.splice(0).map((n) => stopNode(n)));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sapps-p2p041-"));
  dirs.push(d);
  return d;
};
async function core(over: Partial<Parameters<typeof createP2PCore>[0]> = {}) {
  const c = await createP2PCore({ signer: keyPairSigner(generateKeyPair()), db: new Database(":memory:"), network: config(), ...over });
  cores.push(c);
  return c;
}
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const f = path.join(dir, n);
    return statSync(f).isDirectory() ? sourceFiles(f) : f.endsWith(".ts") ? [f] : [];
  });
}

describe("P2P-041 checklist", () => {
  it("a PRIVATE block is refused to every remote peer, authenticated or not, like a missing block", async () => {
    const db = new Database(":memory:");
    initBlockClasses(db);
    const store = { helia: await initHelia("node", tmp()), db };
    try {
      const cid = await putClassifiedBlock(store, Uint8Array.from([1, 2, 3]));
      const stranger = { did: publicKeyToDID(generateKeyPair().publicKey) };
      for (const who of [null, stranger]) await expect(serveBlock(store, cid, who)).rejects.toThrow(UnauthorizedBlockRequest);
      // A block this Hub does not have gives the same answer, so a peer cannot probe what exists.
      const neverStored = CID.createV1(raw.code, await sha256.digest(Uint8Array.from([7, 7, 7])));
      await expect(serveBlock(store, neverStored, stranger)).rejects.toThrow(UnauthorizedBlockRequest);
    } finally {
      await closeHelia(store.helia);
    }
  });

  it("a B2B message with an invalid DID signature is refused and never reaches the bus", async () => {
    const sent: string[] = [];
    const sender = await core({ network: undefined, transport: async (_t, json) => void sent.push(json) });
    const me = await core({ network: undefined, transport: async () => {} });
    await sender.dispatch.send(me.did, tx(sender.did, me.did));
    const got: unknown[] = [];
    me.bus.on("B2BMessageReceived", (e) => got.push(e));

    const env = JSON.parse(sent[0]!);
    const tampered = { ...env, payload: { ...env.payload, payload: { n: 2 } } };
    expect(() => me.dispatch.receive(JSON.stringify(tampered))).toThrow();
    // Signed by a different key while claiming to be the sender.
    const forger = keyPairSigner(generateKeyPair());
    expect(() => me.dispatch.receive(JSON.stringify(signPayloadWith(forger, tx(sender.did, me.did))))).toThrow();
    expect(got).toEqual([]);
  });

  it("a B2B message that fails the schema is refused before sending and on receipt", async () => {
    const sent: string[] = [];
    const sender = await core({ network: undefined, transport: async (_t, json) => void sent.push(json) });
    const me = await core({ network: undefined, transport: async () => {} });
    const bad = { ...tx(sender.did, me.did), "@context": "https://evil.example/vocab" } as unknown as B2BTransaction;
    expect(() => validateB2BMessage(bad)).toThrow();
    await expect(sender.dispatch.send(me.did, bad)).rejects.toThrow();
    expect(sent).toEqual([]);
    // Correctly signed, but not a valid B2BTransaction.
    const signer = keyPairSigner(generateKeyPair());
    const from = publicKeyToDID(signer.publicKey);
    const env = signPayloadWith(signer, { ...tx(from, me.did), module: "Nope" } as never);
    expect(() => me.dispatch.receive(JSON.stringify(env))).toThrow();
  });

  it("no private key appears in a keystore handle, the keystore file, console output or bus events", async () => {
    const real = ed25519.utils.randomPrivateKey.bind(ed25519.utils);
    const made: Uint8Array[] = [];
    vi.spyOn(ed25519.utils, "randomPrivateKey").mockImplementation(() => {
      const k = real();
      made.push(k);
      return k;
    });
    const logged: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map((a) => inspect(a, { depth: 8 })).join(" ")));
    }

    const ks = tmp();
    const created = createKey("hub-a", { keystoreDir: ks, passphrase: "a long test passphrase" });
    expect(made).toHaveLength(1);
    const handle = loadKey("hub-a", { keystoreDir: ks, passphrase: "a long test passphrase" });
    const privHex = Buffer.from(made[0]!).toString("hex");
    const privB64 = Buffer.from(made[0]!).toString("base64");

    const events: string[] = [];
    const bus = createEventBus();
    for (const e of ["BusError", "B2BMessageQueued", "B2BMessageSent", "NodeReady", "PeerReconnected"] as const) {
      bus.on(e, (payload: unknown) => void events.push(inspect(payload, { depth: 8 })));
    }
    const c = await core({ signer: handle, bus });
    await c.start();
    const nobody = publicKeyToDID(generateKeyPair().publicKey);
    await c.dispatch.send(nobody, tx(c.did, nobody)); // fails to deliver: queued, events emitted
    expect(() => c.dispatch.receive("{not json")).toThrow();

    const haystack = [
      inspect(created, { depth: 8, showHidden: true }), inspect(handle, { depth: 8, showHidden: true }),
      JSON.stringify(created), JSON.stringify(handle),
      ...readdirSync(ks).map((f) => readFileSync(join(ks, f), "utf8")),
      ...logged, ...events,
    ].join("\n");
    expect(events.length).toBeGreaterThan(0);
    expect(haystack).not.toContain(privHex);
    expect(haystack).not.toContain(privB64);
  });

  it("no file in src writes to the console", () => {
    for (const f of sourceFiles(SRC)) {
      expect(/\bconsole\.(log|info|warn|error|debug|trace)\(/.test(readFileSync(f, "utf8")), path.relative(SRC, f)).toBe(false);
    }
  });
});

describe("P2P-041 LAN baselines (timed; the steering targets)", () => {
  it("B2B round trip on the LAN (send, delivered, acknowledged) is under 500 ms", async () => {
    const b = await core();
    await b.start();
    const a = await core({ network: config({ bootstrapPeers: b.node!.getMultiaddrs().map(String) }) });
    expect(await a.start()).toBe("online");
    await a.dispatch.send(b.did, tx(a.did, b.did)); // warm up: opens the stream path
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      expect(await a.dispatch.send(b.did, tx(a.did, b.did))).toEqual({ delivered: true });
      times.push(performance.now() - t);
    }
    times.sort((x, y) => x - y);
    expect(times[2]!).toBeLessThan(500);
  });

  it("DHT peer discovery on the LAN (announce, then find from another node) is under 2 s", async () => {
    const boot = async () => {
      const n = await createNode(config({ dhtQueryTimeoutMs: 3_000 }));
      nodes.push(n);
      await startNode(n, createEventBus());
      return n;
    };
    const a = await boot();
    const b = await boot();
    await b.dial(a.getMultiaddrs());
    await until(() => a.getConnections(b.peerId).length > 0);

    const signer = keyPairSigner(generateKeyPair());
    const did = publicKeyToDID(signer.publicKey);
    const record = signHubPeerRecord({
      hubId: randomUUID(), did, vertical: "Farm", name: "F", publicEndpoints: [], capabilities: [], status: "active", publishedAt: new Date().toISOString(),
    }, signer);

    const t = performance.now();
    expect(await announcePeer(a, record, { timeoutMs: 2_000 })).toEqual({ reached: true });
    let found = null;
    await until(async () => (found = await findPeer(b, did, { timeoutMs: 2_000 })) !== null, 2_000);
    expect(performance.now() - t).toBeLessThan(2_000);
    expect(found).toEqual(record);
  });
});
