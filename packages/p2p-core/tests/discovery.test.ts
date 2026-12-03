// TASK-P2P-011: signed hub records on the DHT, and island mode.
import { describe, it, expect, afterEach } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { createEventBus } from "../src/messaging/bus.js";
import type { P2PCoreConfig } from "../src/config.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import {
  announcePeer, findPeer, signHubPeerRecord, verifyHubPeerRecord, InvalidPeerRecord, peerRecordKey,
  peerRecordValidators, peerRecordSelectors, type HubPeerRecord, type UnsignedHubPeerRecord, MAX_CLOCK_SKEW_MS,
} from "../src/network/discovery.js";
import { initPeerCache, upsertPeer } from "../src/network/peerCache.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "../src/identity/did.js";

const config = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"],
  bootstrapPeers: [],
  iceServers: [],
  seednodeEndpoints: [],
  dhtMode: "server",
  natTimeouts: { stunMs: 3_000, turnMs: 5_000, seednodeMs: 10_000 },
  bootstrapTimeoutMs: 400,
  reconnectIntervalMs: 200,
  dhtQueryTimeoutMs: 3_000,
  peerCacheTTLHours: 72,
  outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

const running: HubNode[] = [];
async function boot(over: Partial<P2PCoreConfig> = {}, opts: Parameters<typeof startNode>[2] = {}) {
  const bus = createEventBus();
  const modes: string[] = [];
  bus.on("NodeReady", (e) => modes.push(e.mode));
  const node = await createNode(config(over));
  running.push(node);
  await startNode(node, bus, opts);
  return { node, modes };
}
afterEach(async () => {
  await Promise.all(running.splice(0).map((n) => stopNode(n)));
});

const until = async (check: () => boolean | Promise<boolean>, ms = 8_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
  }
};

const NOW = Date.parse("2026-12-01T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function hub(over: Partial<UnsignedHubPeerRecord> = {}) {
  const signer = keyPairSigner(generateKeyPair());
  const did = publicKeyToDID(signer.publicKey);
  const unsigned: UnsignedHubPeerRecord = {
    hubId: randomUUID(), did, vertical: "Farm", name: "Green Farm", publicEndpoints: ["/ip4/203.0.113.7/tcp/4001"],
    capabilities: ["P2I", "P2P"], status: "active", publishedAt: iso(NOW), ...over,
  };
  return { signer, did, unsigned, record: signHubPeerRecord(unsigned, signer) };
}

describe("HubPeerRecord signing", () => {
  it("a signed record verifies, and verification returns clean data", () => {
    const h = hub();
    expect(verifyHubPeerRecord(h.record, { now: NOW })).toEqual(h.record);
    expect(h.record.signedBy).toBe(h.did);
  });

  it("changing any signed field breaks the signature", () => {
    const h = hub();
    const changes: Array<Partial<HubPeerRecord>> = [
      { hubId: randomUUID() }, { vertical: "Eatery" }, { name: "Other" }, { publicEndpoints: ["/ip4/198.51.100.1/tcp/1"] },
      { capabilities: ["BOM"] }, { status: "suspended" }, { publishedAt: iso(NOW + 1000) },
    ];
    for (const c of changes) expect(() => verifyHubPeerRecord({ ...h.record, ...c }, { now: NOW + 5000 }), JSON.stringify(c)).toThrow(/signature/);
  });

  it("an unsigned record, a malformed signature and unknown fields are refused", () => {
    const h = hub();
    const { signature: _s, ...unsigned } = h.record;
    expect(() => verifyHubPeerRecord(unsigned)).toThrow(InvalidPeerRecord);
    expect(() => verifyHubPeerRecord({ ...h.record, signature: "00" })).toThrow(InvalidPeerRecord);
    expect(() => verifyHubPeerRecord({ ...h.record, signature: "0".repeat(128) })).toThrow(/signature/);
    expect(() => verifyHubPeerRecord({ ...h.record, extra: 1 })).toThrow(InvalidPeerRecord);
    expect(() => verifyHubPeerRecord(null)).toThrow(InvalidPeerRecord);
    expect(() => verifyHubPeerRecord("hello")).toThrow(InvalidPeerRecord);
  });

  it("a record cannot be signed for a DID by a different key", () => {
    const a = hub();
    const other = keyPairSigner(generateKeyPair());
    expect(() => signHubPeerRecord(a.unsigned, other)).toThrow(/not the record's DID/);
  });

  it("a record signed by someone else's key but claiming this DID is refused", () => {
    const victim = hub();
    const attacker = keyPairSigner(generateKeyPair());
    const attackerDid = publicKeyToDID(attacker.publicKey);
    const forged = signHubPeerRecord({ ...victim.unsigned, did: attackerDid }, attacker);
    expect(() => verifyHubPeerRecord({ ...forged, did: victim.did }, { now: NOW })).toThrow(InvalidPeerRecord);
    expect(() => verifyHubPeerRecord({ ...forged, signedBy: attackerDid, did: victim.did }, { now: NOW })).toThrow(/different DID/);
  });

  it("rejects records dated in the future (beyond clock skew) and, when asked, records that are too old", () => {
    const future = hub({ publishedAt: iso(NOW + MAX_CLOCK_SKEW_MS + 1_000) }).record;
    expect(() => verifyHubPeerRecord(future, { now: NOW })).toThrow(/future/);
    const nearFuture = hub({ publishedAt: iso(NOW + MAX_CLOCK_SKEW_MS - 1_000) }).record;
    expect(() => verifyHubPeerRecord(nearFuture, { now: NOW })).not.toThrow();
    const old = hub({ publishedAt: iso(NOW - 10 * 3_600_000) }).record;
    expect(() => verifyHubPeerRecord(old, { now: NOW })).not.toThrow();
    expect(() => verifyHubPeerRecord(old, { now: NOW, maxAgeMs: 3_600_000 })).toThrow(/too old/);
  });

  it("carries only public hub fields", () => {
    const h = hub();
    expect(Object.keys(h.record).sort()).toEqual(
      ["capabilities", "did", "hubId", "name", "publicEndpoints", "publishedAt", "signature", "signedBy", "status", "vertical"]
    );
  });
});

describe("DHT validator and selector", () => {
  const enc = (v: unknown) => new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v));
  const validate = peerRecordValidators["sapps-hub"]!;
  const select = peerRecordSelectors["sapps-hub"]!;

  it("accepts a good record under its own DID's key", () => {
    const h = hub({ publishedAt: iso(Date.now()) });
    expect(() => validate(peerRecordKey(h.did), enc(h.record))).not.toThrow();
  });

  it("refuses the same record under another DID's key", async () => {
    const h = hub({ publishedAt: iso(Date.now()) });
    const other = hub();
    expect(() => validate(peerRecordKey(other.did), enc(h.record))).toThrow(/another DID/);
  });

  it("refuses unsigned, garbage and forged values", () => {
    const h = hub({ publishedAt: iso(Date.now()) });
    const { signature: _s, ...unsigned } = h.record;
    expect(() => validate(peerRecordKey(h.did), enc(unsigned))).toThrow(InvalidPeerRecord);
    expect(() => validate(peerRecordKey(h.did), enc("not json {"))).toThrow(/not JSON/);
    expect(() => validate(peerRecordKey(h.did), enc({ ...h.record, name: "Evil" }))).toThrow(/signature/);
  });

  it("the selector picks the newest valid record and never an invalid one", () => {
    const signer = keyPairSigner(generateKeyPair());
    const did = publicKeyToDID(signer.publicKey);
    const base: UnsignedHubPeerRecord = { hubId: randomUUID(), did, vertical: "Farm", name: "F", publicEndpoints: [], capabilities: [], status: "active", publishedAt: iso(NOW) };
    const older = signHubPeerRecord({ ...base, publishedAt: iso(NOW - 1000) }, signer);
    const newer = signHubPeerRecord({ ...base, publishedAt: iso(NOW) }, signer);
    const forgedNewest = { ...signHubPeerRecord({ ...base, publishedAt: iso(NOW - 2000) }, signer), publishedAt: iso(NOW + 1000) };
    expect(select(peerRecordKey(did), [enc(older), enc(newer), enc(forgedNewest)])).toBe(1);
    expect(select(peerRecordKey(did), [enc(newer), enc(older)])).toBe(0);
  });
});

describe("announce and find over the DHT", () => {
  async function pair() {
    const a = await boot();
    const b = await boot();
    await b.node.dial(a.node.getMultiaddrs());
    await until(() => a.node.getConnections(b.node.peerId).length > 0);
    return { a, b };
  }
  const opts = { timeoutMs: 3_000 };

  it("a record announced on one node is found, intact, from another", async () => {
    const { a, b } = await pair();
    const h = hub({ publishedAt: iso(Date.now()) });
    expect(await announcePeer(a.node, h.record, opts)).toEqual({ reached: true });

    let found: HubPeerRecord | null = null;
    await until(async () => (found = await findPeer(b.node, h.did, opts)) !== null);
    expect(found).toEqual(h.record);
  });

  it("looking up a hub nobody announced gives null, not an error", async () => {
    const { b } = await pair();
    expect(await findPeer(b.node, hub().did, { timeoutMs: 1_500 })).toBeNull();
  });

  it("a node on its own can still announce, and finds nothing for others", async () => {
    const { node } = await boot();
    const h = hub({ publishedAt: iso(Date.now()) });
    await expect(announcePeer(node, h.record, opts)).resolves.toEqual({ reached: false });
    expect(await findPeer(node, hub().did, { timeoutMs: 800 })).toBeNull();
  });

  it("announce refuses a record that does not verify, before anything is sent", async () => {
    const { a } = await pair();
    const h = hub({ publishedAt: iso(Date.now()) });
    await expect(announcePeer(a.node, { ...h.record, name: "Tampered" }, opts)).rejects.toThrow(InvalidPeerRecord);
  });

  it("an unsigned record put straight onto the DHT is discarded by the finder", async () => {
    const { a, b } = await pair();
    const h = hub({ publishedAt: iso(Date.now()) });
    const { signature: _s, ...unsigned } = h.record;
    // Bypass announcePeer on purpose: put the raw bytes the way a hostile peer would.
    const dht = (a.node.services as any).dht;
    try {
      for await (const _ of dht.put(peerRecordKey(h.did), new TextEncoder().encode(JSON.stringify(unsigned)))) void _;
    } catch {
      /* the node's own validator may refuse it right away: also fine */
    }
    expect(await findPeer(b.node, h.did, { timeoutMs: 1_500 })).toBeNull();
    expect(await findPeer(a.node, h.did, { timeoutMs: 1_500 })).toBeNull();
  });

  it("a record signed by another hub put under this hub's key is discarded", async () => {
    const { a, b } = await pair();
    const victim = hub();
    const attacker = hub({ publishedAt: iso(Date.now()) });
    const dht = (a.node.services as any).dht;
    try {
      for await (const _ of dht.put(peerRecordKey(victim.did), new TextEncoder().encode(JSON.stringify(attacker.record)))) void _;
    } catch {
      /* refused on the way in: fine */
    }
    expect(await findPeer(b.node, victim.did, { timeoutMs: 1_500 })).toBeNull();
  });
});

describe("island mode", () => {
  const deadBootstrap = async () => {
    const ghost = await createNode(config()); // never started: only borrowed for a valid peer id
    return `/ip4/127.0.0.1/tcp/1/p2p/${ghost.peerId.toString()}`;
  };

  it("no bootstrap peers and no cache: island, and the node still works", async () => {
    const { node, modes } = await boot();
    expect(modes).toEqual(["island"]);
    expect(node.status).toBe("started");
    const other = await boot();
    await node.dial(other.node.getMultiaddrs()); // local work and dialing out are not blocked
    expect(node.getConnections()).toHaveLength(1);
  });

  it("unreachable bootstrap peers: island, after waiting no longer than the configured timeout", async () => {
    const started = Date.now();
    const { modes } = await boot({ bootstrapPeers: [await deadBootstrap()], bootstrapTimeoutMs: 500 });
    expect(modes).toEqual(["island"]);
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("a reachable bootstrap peer: online", async () => {
    const a = await boot();
    const { modes } = await boot({ bootstrapPeers: a.node.getMultiaddrs().map(String) });
    expect(modes).toEqual(["online"]);
  });

  it("bootstrap down but a cached peer is up: online through the cache", async () => {
    const live = await boot();
    const cache = new Database(":memory:");
    initPeerCache(cache);
    upsertPeer(cache, { hubId: "live", did: "did:key:z6Mklive", publicEndpoints: live.node.getMultiaddrs().map(String) }, { ttlHours: 72, now: Date.now() });
    const { node, modes } = await boot({ bootstrapPeers: [await deadBootstrap()], bootstrapTimeoutMs: 500 }, { peerCache: cache });
    expect(modes).toEqual(["online"]);
    expect(node.getConnections(live.node.peerId).length).toBeGreaterThan(0);
  });

  it("cached peers that are all down: island", async () => {
    const cache = new Database(":memory:");
    initPeerCache(cache);
    upsertPeer(cache, { hubId: "gone", did: "did:key:z6Mkgone", publicEndpoints: [await deadBootstrap()] }, { ttlHours: 72, now: Date.now() });
    const { modes } = await boot({ bootstrapPeers: [await deadBootstrap()], bootstrapTimeoutMs: 500 }, { peerCache: cache });
    expect(modes).toEqual(["island"]);
  });

  it("a cached peer past the 72 hour TTL is not tried", async () => {
    const live = await boot();
    const cache = new Database(":memory:");
    initPeerCache(cache);
    const longAgo = Date.now() - 100 * 3_600_000;
    upsertPeer(cache, { hubId: "stale", did: "did:key:z6Mkstale", publicEndpoints: live.node.getMultiaddrs().map(String) }, { ttlHours: 72, now: longAgo });
    const { node, modes } = await boot({}, { peerCache: cache });
    expect(modes).toEqual(["island"]);
    expect(node.getConnections(live.node.peerId)).toEqual([]);
  });

  it("a junk address in the cache does not stop startup", async () => {
    const live = await boot();
    const cache = new Database(":memory:");
    initPeerCache(cache);
    const now = Date.now();
    upsertPeer(cache, { hubId: "junk", did: "did:key:z6Mkjunk", publicEndpoints: ["/not/an/address"] }, { ttlHours: 72, now });
    upsertPeer(cache, { hubId: "live", did: "did:key:z6Mklive", publicEndpoints: live.node.getMultiaddrs().map(String) }, { ttlHours: 72, now: now - 1000 });
    const { modes } = await boot({}, { peerCache: cache });
    expect(modes).toEqual(["online"]);
  });
});
