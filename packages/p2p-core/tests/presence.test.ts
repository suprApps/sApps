// A Hub announces itself on the DHT and remembers the Hubs it meets.
import { describe, it, expect, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { createEventBus } from "../src/messaging/bus.js";
import type { P2PCoreConfig } from "../src/config.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { findPeer, verifyHubPeerRecord } from "../src/network/discovery.js";
import { startPresence, type HubProfile, type Presence } from "../src/network/presence.js";
import { initPeerCache, getRecent } from "../src/network/peerCache.js";
import { connect, SAPPS_B2B_PROTOCOL } from "../src/network/nat.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID, type Signer } from "../src/identity/did.js";

const config = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"],
  bootstrapPeers: [],
  iceServers: [],
  seednodeEndpoints: [],
  dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 },
  bootstrapTimeoutMs: 300,
  reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_500,
  peerCacheTTLHours: 72,
  outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

const until = async (check: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 40));
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const running: HubNode[] = [];
const presences: Presence[] = [];
afterEach(async () => {
  presences.splice(0).forEach((p) => p.stop());
  await Promise.all(running.splice(0).map((n) => stopNode(n)));
});

async function makeHub(over: Partial<P2PCoreConfig> = {}) {
  const signer: Signer = keyPairSigner(generateKeyPair());
  const did = publicKeyToDID(signer.publicKey);
  const bus = createEventBus();
  const cfg = config(over);
  const node = await createNode(cfg, { identity: signer });
  running.push(node);
  await startNode(node, bus);
  const cache = new Database(":memory:");
  initPeerCache(cache);
  const errors: unknown[] = [];
  bus.on("BusError", (e) => errors.push(e.error));
  const profile: HubProfile = { hubId: randomUUID(), vertical: "Farm", name: `Hub ${did.slice(-6)}`, capabilities: ["P2I", "P2P"], status: "active" };
  const start = (p: Partial<HubProfile> = {}, intervalMs = 60_000) => {
    const presence = startPresence({ node, bus, signer, profile: { ...profile, ...p }, config: cfg, peerCache: cache, intervalMs });
    presences.push(presence);
    return presence;
  };
  return { signer, did, bus, node, cfg, cache, errors, profile, start };
}
type H = Awaited<ReturnType<typeof makeHub>>;

async function link(a: H, b: H) {
  await a.node.dial(b.node.getMultiaddrs());
  await until(() => b.node.getConnections(a.node.peerId).length > 0);
}
/** The DHT adds a peer to its routing table after identify finishes: wait until a lookup can run. */
const lookup = (from: H, did: string) => findPeer(from.node, did, { timeoutMs: 1_500 });

describe("announcing", () => {
  it("publishes a signed record other Hubs can find by DID", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await link(a, b);
    const presence = a.start({ name: "Green Farm", capabilities: ["P2I", "BOM", "P2P"] });

    await until(async () => (await presence.announceNow()).reached);
    let found = null as Awaited<ReturnType<typeof lookup>>;
    await until(async () => (found = await lookup(b, a.did)) !== null);

    expect(found).toMatchObject({ hubId: a.profile.hubId, did: a.did, vertical: "Farm", name: "Green Farm", capabilities: ["P2I", "BOM", "P2P"], status: "active" });
    expect(() => verifyHubPeerRecord(found)).not.toThrow(); // it really is signed by the Hub's own key
    expect(found!.publicEndpoints.length).toBeGreaterThan(0);
  });

  it("the record lists the node's own addresses by default, or exactly the ones given", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await link(a, b);
    const own = a.start();
    await until(async () => (await own.announceNow()).reached);
    let rec = null as Awaited<ReturnType<typeof lookup>>;
    await until(async () => (rec = await lookup(b, a.did)) !== null);
    expect(rec!.publicEndpoints.sort()).toEqual(a.node.getMultiaddrs().map(String).sort());

    own.stop();
    const custom = a.start({ publicEndpoints: ["/dns4/hub.example.test/tcp/443/wss"] });
    await until(async () => (await custom.announceNow()).reached);
    await until(async () => (await lookup(b, a.did))?.publicEndpoints[0] === "/dns4/hub.example.test/tcp/443/wss");
  });

  it("announcing again publishes a newer record, and the newest wins", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await link(a, b);
    const presence = a.start({ status: "active" });
    await until(async () => (await presence.announceNow()).reached);
    let first = null as Awaited<ReturnType<typeof lookup>>;
    await until(async () => (first = await lookup(b, a.did)) !== null);

    presence.stop();
    const later = a.start({ status: "suspended" });
    await until(async () => (await later.announceNow()).reached);
    await until(async () => (await lookup(b, a.did))?.status === "suspended");
    const second = (await lookup(b, a.did))!;
    expect(Date.parse(second.publishedAt)).toBeGreaterThan(Date.parse(first!.publishedAt));
  });

  it("carries only public fields: no key, seat, billing or agent data", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await link(a, b);
    const presence = a.start();
    await until(async () => (await presence.announceNow()).reached);
    let rec = null as Awaited<ReturnType<typeof lookup>>;
    await until(async () => (rec = await lookup(b, a.did)) !== null);
    expect(Object.keys(rec!).sort()).toEqual(["capabilities", "did", "hubId", "name", "publicEndpoints", "publishedAt", "signature", "signedBy", "status", "vertical"]);
  });

  it("alone: reports nobody reached, does not throw, and does not touch the bus with errors", async () => {
    const a = await makeHub();
    const presence = a.start();
    expect(await presence.announceNow()).toEqual({ reached: false });
    await presence.run();
    expect(a.errors).toEqual([]);
  });

  it("when a peer appears, the Hub announces by itself on the next tick, with no manual call", async () => {
    const a = await makeHub();
    const b = await makeHub();
    a.start({}, 200); // short interval for the test
    await sleep(300); // alone: nothing happens
    await link(a, b);
    await until(async () => (await lookup(b, a.did)) !== null, 12_000);
  });

  it("stop() ends the ticks: nothing is announced afterwards", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await link(a, b);
    const presence = a.start({}, 150);
    await until(async () => (await lookup(b, a.did)) !== null);
    presence.stop();
    const at = (await lookup(b, a.did))!.publishedAt;
    await sleep(700);
    expect((await lookup(b, a.did))!.publishedAt).toBe(at);
    expect(await presence.announceNow()).toEqual({ reached: false });
  });
});

describe("remembering peers", () => {
  it("a connected Hub with a record is cached with its endpoints; a Hub without one is not", async () => {
    const a = await makeHub();
    const b = await makeHub();
    const stranger = await makeHub(); // connected, never announces
    await link(a, b);
    await link(a, stranger);

    const bPresence = b.start({ name: "Maker", vertical: "Manufacturer" });
    await link(b, a);
    await until(async () => (await bPresence.announceNow()).reached);

    const aPresence = a.start();
    await until(async () => (await aPresence.refreshNow()) >= 1);
    const cached = getRecent(a.cache, 72);
    expect(cached.map((c) => c.did)).toEqual([b.did]);
    expect(cached[0]!.hubId).toBe(b.profile.hubId);
    expect(cached.map((c) => c.multiaddr).sort()).toEqual(b.node.getMultiaddrs().map(String).sort());
  });

  it("expiry follows the configured TTL", async () => {
    const a = await makeHub({ peerCacheTTLHours: 2 });
    const b = await makeHub();
    await link(a, b);
    const bPresence = b.start();
    await until(async () => (await bPresence.announceNow()).reached);
    const aPresence = a.start();
    await until(async () => (await aPresence.refreshNow()) >= 1);
    const [row] = getRecent(a.cache, 72);
    expect(row!.ttlExpiry - row!.lastSeen).toBe(2 * 3_600_000);
  });

  it("a Hub never caches itself, and with no cache configured nothing is stored", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await link(a, b);
    const bPresence = b.start();
    await until(async () => (await bPresence.announceNow()).reached);
    const noCache = startPresence({ node: a.node, bus: a.bus, signer: a.signer, profile: a.profile, config: a.cfg, intervalMs: 60_000 });
    presences.push(noCache);
    expect(await noCache.refreshNow()).toBe(0);
    const self = a.start();
    await until(async () => (await self.refreshNow()) >= 1);
    expect(getRecent(a.cache, 72).some((c) => c.did === a.did)).toBe(false);
  });

  it("a failed lookup is skipped quietly", async () => {
    const a = await makeHub();
    const b = await makeHub(); // connected but no record
    await link(a, b);
    const presence = a.start();
    expect(await presence.refreshNow()).toBe(0);
    expect(getRecent(a.cache, 72)).toEqual([]);
  });

  it("the cache then brings an island Hub back: it dials a remembered peer when its bootstrap list is dead", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await link(a, b);
    const bPresence = b.start();
    await until(async () => (await bPresence.announceNow()).reached);
    const aPresence = a.start();
    await until(async () => (await aPresence.refreshNow()) >= 1);

    // A restarts with a dead bootstrap peer but the same cache.
    await stopNode(a.node);
    const bus = createEventBus();
    const modes: string[] = [];
    bus.on("NodeReady", (e) => modes.push(e.mode));
    const again = await createNode(config({ bootstrapPeers: ["/ip4/127.0.0.1/tcp/1/p2p/12D3KooWGzxzKZYveHXtpG6AsrUJBcWxHBFS2HsEoGTxrMLvKXtf"] }));
    running.push(again);
    await startNode(again, bus, { peerCache: a.cache });
    expect(modes).toEqual(["online"]);
    expect(again.getConnections(b.node.peerId).length).toBeGreaterThan(0);
  });
});

describe("the transport remembers what it finds", () => {
  it("connect() hands every verified record to onRecord", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await link(a, b);
    const bPresence = b.start();
    await until(async () => (await bPresence.announceNow()).reached);
    await until(async () => (await lookup(a, b.did)) !== null);

    await b.node.handle(SAPPS_B2B_PROTOCOL, async (stream) => { await stream.close(); }); // connect() opens this protocol
    const seen = vi.fn();
    const result = await connect(a.node, b.did, a.cfg, { bus: a.bus, onRecord: seen });
    expect(result).not.toBeNull();
    expect(seen).toHaveBeenCalled();
    expect(seen.mock.calls[0]![0]).toMatchObject({ did: b.did, hubId: b.profile.hubId });
  });
});

describe("a profile that is asked for again each time", () => {
  it("null means do not announce; a throwing profile is reported and skipped; a change shows on the next announcement", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await link(a, b);
    let next: HubProfile | null = null;
    let boom = false;
    const presence = startPresence({
      node: a.node, bus: a.bus, signer: a.signer, config: a.cfg, intervalMs: 60_000,
      profile: () => {
        if (boom) throw new Error("tenancy database unavailable");
        return next;
      },
    });
    presences.push(presence);

    expect(await presence.announceNow()).toEqual({ reached: false }); // null: nothing published
    expect(await lookup(b, a.did)).toBeNull();

    boom = true;
    expect(await presence.announceNow()).toEqual({ reached: false }); // reported, not thrown
    expect(a.errors.map((e) => (e as Error).message)).toContain("tenancy database unavailable");
    boom = false;

    next = { ...a.profile, status: "active" };
    await until(async () => (await presence.announceNow()).reached);
    await until(async () => (await lookup(b, a.did))?.status === "active");

    next = { ...a.profile, status: "suspended" };
    await until(async () => (await presence.announceNow()).reached);
    await until(async () => (await lookup(b, a.did))?.status === "suspended");

    next = null; // withdrawn: one last "suspended" record, then silence
    await until(async () => (await presence.announceNow()).reached);
    const at = (await lookup(b, a.did))!.publishedAt;
    expect(await presence.announceNow()).toEqual({ reached: false });
    expect((await lookup(b, a.did))!.publishedAt).toBe(at);
    expect((await lookup(b, a.did))!.status).toBe("suspended");
  });
});
