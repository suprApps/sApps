// Signed address records and the directory: a Hub with only the connection code finds the Seednode.
// Real in-process libp2p nodes on loopback (plain ws), so the tests allow local addresses; the refusal tests do not.
import { afterEach, describe, expect, it } from "vitest";
import {
  ADDR_MAX_LIFETIME_MS, AddrRecordError, SeednodeLink, createAddrDirectory, decodeConnectionCode, encodeConnectionCode, lookupAddrRecord, publishAddrRecord,
  registerAddrDirectory, signAddrRecord, verifyAddrRecord, isPublicSeednodeAddr, type AddrDirectory, type AddrRecord,
} from "../src/index.js";
import type { P2PCoreConfig } from "../src/config.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID, type Signer } from "../src/identity/did.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { createEventBus } from "../src/messaging/bus.js";
import { peerIdFromDid } from "../src/network/nat.js";
import type { NodeLimitsInput } from "../src/network/limits.js";

const config = (): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0/ws"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});

const nodes: HubNode[] = [];
afterEach(async () => {
  await Promise.all(nodes.splice(0).map((n) => stopNode(n).catch(() => {})));
});
async function start(identity?: Signer): Promise<HubNode> {
  const n = await createNode(config(), { limits: { inboundConnectionThreshold: 1_000 }, ...(identity ? { identity } : {}) });
  await startNode(n, createEventBus());
  nodes.push(n);
  return n;
}
const wsAddr = (n: HubNode): string => n.getMultiaddrs().map((a) => a.toString()).find((a) => a.includes("/ws/p2p/"))!;
const LOCAL = { allowLocalAddrs: true } as const;
const T0 = new Date("2026-12-15T10:00:00.000Z");
const clock = (d: Date) => () => d;

async function directoryPeer(extra: { directory?: AddrDirectory; limits?: NodeLimitsInput } = {}) {
  const node = await start();
  const reg = await registerAddrDirectory(node, { ...LOCAL, ...extra });
  return { node, addr: wsAddr(node), ...reg };
}

/** A Seednode: a node with a fixed key that listens, plus a record for its current address. */
async function seednode(signer = keyPairSigner(generateKeyPair()), seq = 1): Promise<{ signer: Signer; did: string; node: HubNode; record: AddrRecord }> {
  const node = await start(signer);
  const record = signAddrRecord(signer, { addrs: [wsAddr(node)], seq, issuedAt: new Date() });
  return { signer, did: publicKeyToDID(signer.publicKey), node, record };
}

const code = (did: string) => encodeConnectionCode(did);
const refusal = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return "accepted"; } catch (e) { return e instanceof AddrRecordError ? e.code : `other:${String(e)}`; }
};

describe("verifyAddrRecord (pure)", () => {
  const signer = keyPairSigner(generateKeyPair());
  const did = publicKeyToDID(signer.publicKey);
  const peer = peerIdFromDid(did);
  const good = (over: Partial<{ addrs: string[]; seq: number; issuedAt: Date; ttlMs: number }> = {}) =>
    signAddrRecord(signer, { addrs: [`/dns4/seed.example.com/tcp/443/tls/ws/p2p/${peer}`], seq: 5, issuedAt: T0, ...over });
  const opts = { now: clock(new Date(T0.getTime() + 60_000)), expectDid: did };

  it("accepts a good record", () => {
    expect(verifyAddrRecord(good(), opts)).toMatchObject({ did, peerId: peer, seq: 5 });
  });

  it("refuses a forged or changed record", () => {
    const r = good();
    const changed = { ...r, addrs: [`/dns4/evil.example.com/tcp/443/tls/ws/p2p/${peer}`] };
    expect(() => verifyAddrRecord(changed, opts)).toThrow(/bad_signature/);
    expect(() => verifyAddrRecord({ ...r, seq: 6 }, opts)).toThrow(/bad_signature/);
    // Signed by another key but claiming this Seednode.
    const other = keyPairSigner(generateKeyPair());
    const forged = signAddrRecord(other, { addrs: [`/dns4/seed.example.com/tcp/443/tls/ws/p2p/${peerIdFromDid(publicKeyToDID(other.publicKey))}`], seq: 9, issuedAt: T0 });
    expect(() => verifyAddrRecord({ ...forged, did, peerId: peer, addrs: [`/dns4/seed.example.com/tcp/443/tls/ws/p2p/${peer}`] }, opts)).toThrow(/bad_signature/);
  });

  it("refuses an expired record and one dated in the future", () => {
    expect(() => verifyAddrRecord(good({ ttlMs: 30_000 }), opts)).toThrow(/expired/);
    expect(() => verifyAddrRecord(good({ issuedAt: new Date(T0.getTime() + 3_600_000) }), opts)).toThrow(/not_yet_valid/);
    expect(() => verifyAddrRecord(good({ ttlMs: ADDR_MAX_LIFETIME_MS + 1 }), opts)).toThrow(/malformed/);
  });

  it("refuses a record for another key than the code", () => {
    const other = keyPairSigner(generateKeyPair());
    const theirs = signAddrRecord(other, { addrs: [`/dns4/seed.example.com/tcp/443/tls/ws/p2p/${peerIdFromDid(publicKeyToDID(other.publicKey))}`], seq: 1, issuedAt: T0 });
    expect(() => verifyAddrRecord(theirs, opts)).toThrow(/wrong_key/);
  });

  it("refuses an older sequence number (replay) and takes an equal or newer one", () => {
    expect(() => verifyAddrRecord(good({ seq: 4 }), { ...opts, minSeq: 5 })).toThrow(/replay/);
    expect(verifyAddrRecord(good({ seq: 5 }), { ...opts, minSeq: 5 }).seq).toBe(5);
    expect(verifyAddrRecord(good({ seq: 6 }), { ...opts, minSeq: 5 }).seq).toBe(6);
  });

  it.each([
    ["an IPv4 address", "/ip4/203.0.113.5/tcp/443/tls/ws"],
    ["an IPv6 address", "/ip6/2001:db8::1/tcp/443/tls/ws"],
    ["a DNS name that is an IP", "/dns4/203.0.113.5/tcp/443/tls/ws"],
    ["localhost", "/dns4/localhost/tcp/443/tls/ws"],
    ["a .local name", "/dns4/seed.local/tcp/443/tls/ws"],
    ["a name with no dot", "/dns4/seedbox/tcp/443/tls/ws"],
    ["plain ws", "/dns4/seed.example.com/tcp/443/ws"],
    ["loopback ws", "/ip4/127.0.0.1/tcp/4100/ws"],
  ])("refuses %s", (_name, base) => {
    const r = signAddrRecord(signer, { addrs: [`${base}/p2p/${peer}`], seq: 1, issuedAt: T0 });
    expect(() => verifyAddrRecord(r, opts)).toThrow(/bad_address/);
  });

  it("refuses an address that ends in another peer id", () => {
    const r = signAddrRecord(signer, { addrs: [`/dns4/seed.example.com/tcp/443/tls/ws/p2p/${peerIdFromDid(publicKeyToDID(keyPairSigner(generateKeyPair()).publicKey))}`], seq: 1, issuedAt: T0 });
    expect(() => verifyAddrRecord(r, opts)).toThrow(/bad_address/);
    expect(isPublicSeednodeAddr(`/dns4/seed.example.com/tcp/443/tls/ws/p2p/${peer}`, peer)).toBe(true);
  });

  it("refuses junk", () => {
    for (const junk of [null, 5, "x", {}, { type: "AddrRecord" }, { ...good(), extra: 1 }]) expect(() => verifyAddrRecord(junk, opts)).toThrow(/malformed/);
  });
});

describe("directory peers and lookup", () => {
  it("5 of 5: a Hub with only the connection code finds the Seednode and connects to it", async () => {
    const dirA = await directoryPeer();
    const dirB = await directoryPeer();
    const seed = await seednode();
    expect(await publishAddrRecord(seed.node, [dirA.addr, dirB.addr], seed.record, LOCAL)).toEqual([{ addr: dirA.addr, ok: true }, { addr: dirB.addr, ok: true }]);
    const theCode = code(seed.did); // the only thing a Hub is given
    let found = 0;
    for (let i = 0; i < 5; i++) {
      const hub = await start();
      const link = new SeednodeLink(hub, decodeConnectionCode(theCode), [dirA.addr, dirB.addr], LOCAL);
      const conn = await link.connect();
      if (conn.remotePeer.toString() === peerIdFromDid(seed.did) && link.current?.seq === 1) found += 1;
    }
    expect(found).toBe(5);
  });

  it("3 of 3 refused: forged, expired and wrong-key records served by a bad directory peer", async () => {
    const seed = await seednode();
    const attacker = await seednode();
    const stale = signAddrRecord(seed.signer, { addrs: [wsAddr(seed.node)], seq: 1, issuedAt: new Date(Date.now() - 3_600_000), ttlMs: 1_000 });
    const forged: AddrRecord = { ...seed.record, addrs: [wsAddr(attacker.node)] }; // address swapped, signature kept
    const answers = new Map<string, AddrRecord>();
    const lying: AddrDirectory = { put: () => "stored", get: () => answers.get("now") ?? null, size: 0 };
    const bad = await directoryPeer({ directory: lying });
    const hub = await start();
    const ask = () => lookupAddrRecord(hub, seed.did, [bad.addr], LOCAL);

    answers.set("now", forged);
    expect(await refusal(ask())).toBe("bad_signature");
    answers.set("now", stale);
    expect(await refusal(ask())).toBe("expired");
    answers.set("now", attacker.record); // a valid record, for the attacker's key
    expect(await refusal(ask())).toBe("wrong_key");
    answers.set("now", seed.record);
    expect(await refusal(ask())).toBe("accepted");
  });

  it("refuses a replayed older record once a newer one is known", async () => {
    const seed = await seednode();
    const answers = new Map<string, AddrRecord>();
    const bad = await directoryPeer({ directory: { put: () => "stored", get: () => answers.get("now") ?? null, size: 0 } });
    const hub = await start();
    const link = new SeednodeLink(hub, seed.did, [bad.addr], LOCAL);
    answers.set("now", signAddrRecord(seed.signer, { addrs: [wsAddr(seed.node)], seq: 7, issuedAt: new Date() }));
    expect((await link.refresh()).seq).toBe(7);
    answers.set("now", signAddrRecord(seed.signer, { addrs: [wsAddr(seed.node)], seq: 3, issuedAt: new Date() }));
    expect(await refusal(link.refresh())).toBe("replay");
    expect(link.current?.seq).toBe(7);
  });

  it("refuses an IP address record in the default mode (what a real Hub does)", async () => {
    const seed = await seednode();
    const dir = await directoryPeer();
    await publishAddrRecord(seed.node, [dir.addr], seed.record, LOCAL);
    const hub = await start();
    expect(await refusal(lookupAddrRecord(hub, seed.did, [dir.addr]))).toBe("bad_address");
  });

  it("works with 1 of 2 directory peers killed", async () => {
    const dirA = await directoryPeer();
    const dirB = await directoryPeer();
    const seed = await seednode();
    await publishAddrRecord(seed.node, [dirA.addr, dirB.addr], seed.record, LOCAL);
    await stopNode(dirA.node);
    let found = 0;
    for (let i = 0; i < 3; i++) {
      const hub = await start();
      const r = await lookupAddrRecord(hub, seed.did, [dirA.addr, dirB.addr], LOCAL);
      if (r.did === seed.did) found += 1;
    }
    expect(found).toBe(3);
    // Both killed: a plain "unreachable", not a hang.
    await stopNode(dirB.node);
    expect(await refusal(lookupAddrRecord(await start(), seed.did, [dirA.addr, dirB.addr], { ...LOCAL, timeoutMs: 1_500 }))).toBe("unreachable");
  });

  it("says not_found when a directory peer answers but holds no record", async () => {
    const dir = await directoryPeer();
    expect(await refusal(lookupAddrRecord(await start(), publicKeyToDID(keyPairSigner(generateKeyPair()).publicKey), [dir.addr], LOCAL))).toBe("not_found");
  });

  it("address change: the Hub heals without a new code", async () => {
    const dir = await directoryPeer();
    const signer = keyPairSigner(generateKeyPair());
    const first = await seednode(signer, 1);
    await publishAddrRecord(first.node, [dir.addr], first.record, LOCAL);
    const hub = await start();
    const theCode = code(first.did);
    const link = new SeednodeLink(hub, decodeConnectionCode(theCode), [dir.addr], LOCAL);
    expect((await link.connect()).remotePeer.toString()).toBe(peerIdFromDid(first.did));
    const oldAddr = link.current!.addrs[0]!;

    // The Seednode restarts on another address (the tunnel name changed) and publishes a newer record.
    await stopNode(first.node);
    const second = await seednode(signer, 2);
    expect(wsAddr(second.node)).not.toBe(oldAddr);
    await publishAddrRecord(second.node, [dir.addr], second.record, LOCAL);

    const conn = await link.connect(); // first dial fails, the directory is asked again
    expect(conn.remotePeer.toString()).toBe(peerIdFromDid(first.did));
    expect(link.current).toMatchObject({ seq: 2, addrs: [wsAddr(second.node)] });
    expect(code(second.did)).toBe(theCode); // same code
  });
});

describe("directory limits (on by default)", () => {
  it("stores nothing for a forged, expired or too-long record, and answers every one the same way", async () => {
    const dir = await directoryPeer();
    const seed = await seednode();
    const hub = await start();
    const forged = { ...seed.record, seq: 99 };
    const expired = signAddrRecord(seed.signer, { addrs: [wsAddr(seed.node)], seq: 2, issuedAt: new Date(Date.now() - 7_200_000), ttlMs: 60_000 });
    const tooLong = signAddrRecord(seed.signer, { addrs: [wsAddr(seed.node)], seq: 3, issuedAt: new Date(), ttlMs: ADDR_MAX_LIFETIME_MS + 1 });
    for (const r of [forged, expired, tooLong]) expect(await publishAddrRecord(hub, [dir.addr], r, LOCAL)).toEqual([{ addr: dir.addr, ok: false }]);
    expect(dir.directory.size).toBe(0);
    // Default mode: a directory peer refuses an IP address even when the record is well signed.
    const strictNode = await start();
    await registerAddrDirectory(strictNode, {});
    expect(await publishAddrRecord(hub, [wsAddr(strictNode)], seed.record, LOCAL)).toEqual([{ addr: wsAddr(strictNode), ok: false }]);
  });

  it("keeps at most maxDirectoryRecords records; a stored Seednode can still update", async () => {
    const dir = await directoryPeer({ limits: { maxDirectoryRecords: 2 } });
    const hub = await start();
    const mk = (seq: number, s = keyPairSigner(generateKeyPair())) => ({ s, r: signAddrRecord(s, { addrs: [`/ip4/127.0.0.1/tcp/9/ws/p2p/${peerIdFromDid(publicKeyToDID(s.publicKey))}`], seq, issuedAt: new Date() }) });
    const a = mk(1), b = mk(1), c = mk(1);
    expect((await publishAddrRecord(hub, [dir.addr], a.r, LOCAL))[0]!.ok).toBe(true);
    expect((await publishAddrRecord(hub, [dir.addr], b.r, LOCAL))[0]!.ok).toBe(true);
    expect((await publishAddrRecord(hub, [dir.addr], c.r, LOCAL))[0]!.ok).toBe(false);
    expect((await publishAddrRecord(hub, [dir.addr], mk(2, a.s).r, LOCAL))[0]!.ok).toBe(true); // update
    expect((await publishAddrRecord(hub, [dir.addr], a.r, LOCAL))[0]!.ok).toBe(false); // older: replay
    expect(dir.directory.size).toBe(2);
  });

  it("drops a peer that asks too fast (per-peer rate limit)", async () => {
    const dir = await directoryPeer({ limits: { rate: { addr: { burst: 3, perSec: 0.01 } } } });
    const hub = await start();
    const did = publicKeyToDID(keyPairSigner(generateKeyPair()).publicKey);
    const outcomes: string[] = [];
    for (let i = 0; i < 6; i++) outcomes.push(await refusal(lookupAddrRecord(hub, did, [dir.addr], { ...LOCAL, timeoutMs: 1_500 })));
    expect(outcomes.slice(0, 3)).toEqual(["not_found", "not_found", "not_found"]);
    expect(outcomes.slice(3)).toEqual(["unreachable", "unreachable", "unreachable"]);
  });

  it("the directory store forgets expired records and is not fooled by an equal sequence with another signature", () => {
    let now = T0;
    const d = createAddrDirectory({ maxRecords: 5, now: () => now });
    const s = keyPairSigner(generateKeyPair());
    const addr = `/dns4/seed.example.com/tcp/443/tls/ws/p2p/${peerIdFromDid(publicKeyToDID(s.publicKey))}`;
    const r = signAddrRecord(s, { addrs: [addr], seq: 1, issuedAt: T0, ttlMs: 60_000 });
    expect(d.put(r)).toBe("stored");
    expect(d.put(r)).toBe("same");
    expect(d.put({ ...r, signature: "0".repeat(128) })).toBe("replay");
    now = new Date(T0.getTime() + 61_000);
    expect(d.get(r.did)).toBeNull();
    expect(d.size).toBe(0);
  });
});
