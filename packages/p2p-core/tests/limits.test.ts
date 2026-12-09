// Flood test: the node caps, the per-peer rate limits and the token bucket, with real libp2p nodes on loopback.
import { describe, it, expect, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { createEventBus } from "../src/messaging/bus.js";
import { MemoryReplayGuard } from "../src/messaging/replayGuard.js";
import type { P2PCoreConfig } from "../src/config.js";
import { createNode, startNode, stopNode, type HubNode, type CreateNodeOptions } from "../src/network/node.js";
import { SAPPS_B2B_PROTOCOL } from "../src/network/nat.js";
import { encodeFrame, readFrame, registerB2BHandler, type B2BAck } from "../src/network/b2bTransport.js";
import { createSeatAckClient, registerSeatAckHandler, SAPPS_SEAT_ACK_PROTOCOL } from "../src/network/seatAck.js";
import { createRateLimiter } from "../src/network/rateLimit.js";
import { InvalidNodeLimits, parseNodeLimits, REFUSED } from "../src/network/limits.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID, type Signer } from "../src/identity/did.js";
import type { Stream } from "@libp2p/interface";

const config = (): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});

const running: HubNode[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((s) => s().catch(() => {})));
  await Promise.all(running.splice(0).map((n) => stopNode(n)));
});

async function peer(options: CreateNodeOptions = {}) {
  const signer: Signer = keyPairSigner(generateKeyPair());
  const node = await createNode(config(), { identity: signer, ...options });
  running.push(node);
  await startNode(node, createEventBus());
  return { signer, did: publicKeyToDID(signer.publicKey), node, addrs: node.getMultiaddrs().map((a) => a.toString()) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ctxFor = (did: string) => ({ bus: createEventBus(), hubDid: did, replayGuard: new MemoryReplayGuard() });
const openStreams = (node: HubNode, protocol: string) => node.getConnections().flatMap((c) => c.streams).filter((s) => s.protocol === protocol);
/** The limits the connection tests need: only the cap under test can stop the flood. */
const wide = { inboundConnectionThreshold: 10_000, maxIncomingPendingConnections: 1_000 };

describe("token bucket", () => {
  it("lets a burst through, refuses the rest, and refills with the clock", () => {
    let t = 0;
    const rl = createRateLimiter({ burst: 3, perSec: 2, maxKeys: 10, now: () => t });
    expect([rl.allow("a"), rl.allow("a"), rl.allow("a"), rl.allow("a")]).toEqual([true, true, true, false]);
    expect(rl.allow("b")).toBe(true); // another peer has its own bucket
    t += 500; // one token back
    expect([rl.allow("a"), rl.allow("a")]).toEqual([true, false]);
    t += 60_000; // never above the burst
    expect([rl.allow("a"), rl.allow("a"), rl.allow("a"), rl.allow("a")]).toEqual([true, true, true, false]);
  });

  it("keeps its table at or below maxKeys under many distinct peers", () => {
    const rl = createRateLimiter({ burst: 1, perSec: 1, maxKeys: 100, now: () => 0 });
    for (let i = 0; i < 50_000; i++) rl.allow(`peer-${i}`);
    expect(rl.size).toBe(100);
  });

  it("drops the peer used longest ago, not the busy one", () => {
    const rl = createRateLimiter({ burst: 1, perSec: 0.01, maxKeys: 2, now: () => 0 });
    rl.allow("busy");
    rl.allow("idle");
    expect(rl.allow("busy")).toBe(false); // refreshes "busy"; "idle" is now the stalest
    rl.allow("new"); // evicts "idle"
    expect(rl.allow("busy")).toBe(false); // still has its empty bucket
  });
});

describe("limits config", () => {
  it("has safe defaults", () => {
    const l = parseNodeLimits();
    expect(l).toMatchObject({ maxConnections: 300, maxIncomingPendingConnections: 10, maxConnectionsPerPeer: 8 });
    expect(l.streams.b2b).toEqual({ maxInbound: 8, maxOutbound: 8 });
    expect(l.rate.seatAck.burst).toBe(5);
  });

  it.each([
    [{ maxConnections: 0 }],
    [{ maxConnections: 1_000_000 }],
    [{ maxConnectionsPerPeer: -1 }],
    [{ streams: { b2b: { maxInbound: 0 } } }],
    [{ rate: { b2b: { burst: 0 } } }],
    [{ rate: { maxPeers: 0 } }],
    [{ unknown: 1 }],
  ])("refuses %j", (bad) => {
    expect(() => parseNodeLimits(bad)).toThrow(InvalidNodeLimits);
  });
});

describe("connection caps", () => {
  it("one peer opening many connections stays at maxConnectionsPerPeer", async () => {
    const server = await peer({ limits: { ...wide, maxConnectionsPerPeer: 3 } });
    const client = await peer();
    for (let i = 0; i < 10; i++) await client.node.dial(server.node.getMultiaddrs(), { force: true }).catch(() => {});
    await sleep(300);
    expect(server.node.getConnections(client.node.peerId).length).toBeLessThanOrEqual(3);
    expect(server.node.getConnections(client.node.peerId).length).toBeGreaterThan(0);
  });

  it("many peers cannot push the node past maxConnections, and a connection that was there stays", async () => {
    const server = await peer({ limits: { ...wide, maxConnections: 4 } });
    const clients = await Promise.all(Array.from({ length: 12 }, () => peer()));
    // One after the other: libp2p counts open connections when a new one arrives, so a same-instant burst is only
    // bounded by maxIncomingPendingConnections (see the next test) and libp2p's best-effort pruner.
    for (const c of clients) await c.node.dial(server.node.getMultiaddrs()).catch(() => {});
    await sleep(300);
    expect(server.node.getConnections().length).toBeLessThanOrEqual(4);
    expect(server.node.getConnections().length).toBeGreaterThan(0);
  });

  it("a same-instant burst is held by maxIncomingPendingConnections", async () => {
    const server = await peer({ limits: { inboundConnectionThreshold: 10_000, maxIncomingPendingConnections: 2, maxConnections: 4 } });
    const clients = await Promise.all(Array.from({ length: 12 }, () => peer()));
    await Promise.all(clients.map((c) => c.node.dial(server.node.getMultiaddrs()).catch(() => {})));
    await sleep(300);
    expect(server.node.getConnections().length).toBeLessThan(12);
  });
});

describe("stream caps", () => {
  it("one connection cannot hold more than maxInbound streams of a protocol", async () => {
    const server = await peer({ limits: wide });
    stops.push(await registerB2BHandler(server.node, ctxFor(server.did), { readTimeoutMs: 20_000, limits: { streams: { b2b: { maxInbound: 2 } } } }));
    const client = await peer();
    const conn = await client.node.dial(server.node.getMultiaddrs());
    const opened: Stream[] = [];
    for (let i = 0; i < 6; i++) {
      try {
        opened.push(await conn.newStream(SAPPS_B2B_PROTOCOL)); // opened and left silent: the handler waits for a frame
      } catch {
        /* refused by the Seednode side */
      }
    }
    await sleep(300);
    expect(openStreams(server.node, SAPPS_B2B_PROTOCOL).length).toBeLessThanOrEqual(2);
    opened.forEach((s) => s.abort(new Error("done")));
  });
});

describe("B2B rate limit", () => {
  const ask = async (conn: Awaited<ReturnType<HubNode["dial"]>>): Promise<B2BAck> => {
    const stream = await conn.newStream(SAPPS_B2B_PROTOCOL);
    stream.send(encodeFrame("{}")); // not a valid message: only the answer matters
    const ack = JSON.parse(await readFrame(stream, 64 * 1024, AbortSignal.timeout(2_000))) as B2BAck;
    await stream.close().catch(() => {});
    return ack;
  };

  it("a peer far over its rate gets the fixed refusal, and the refusal says nothing else", async () => {
    let t = 1_000;
    const server = await peer({ limits: wide });
    stops.push(await registerB2BHandler(server.node, ctxFor(server.did), { clock: () => t, limits: { rate: { b2b: { burst: 3, perSec: 1 } } } }));
    const client = await peer();
    const conn = await client.node.dial(server.node.getMultiaddrs());
    const answers: B2BAck[] = [];
    for (let i = 0; i < 20; i++) answers.push(await ask(conn));
    const refused = answers.filter((a) => a.status === "rejected" && a.reason === REFUSED);
    expect(answers.slice(0, 3).some((a) => a.status === "rejected" && a.reason === REFUSED)).toBe(false);
    expect(refused).toHaveLength(17);
    expect(refused.every((a) => JSON.stringify(a) === JSON.stringify({ status: "rejected", reason: REFUSED }))).toBe(true);
    t += 2_000; // the clock moves: two tokens are back
    const later = [await ask(conn), await ask(conn), await ask(conn)];
    expect(later.map((a) => a.status === "rejected" && a.reason === REFUSED)).toEqual([false, false, true]);
  });

  it("while one peer floods, a second peer still gets a normal answer within 1 s", async () => {
    const server = await peer({ limits: wide });
    stops.push(await registerB2BHandler(server.node, ctxFor(server.did), { limits: { rate: { b2b: { burst: 5, perSec: 1 } } } }));
    const flooder = await peer();
    const polite = await peer();
    const fconn = await flooder.node.dial(server.node.getMultiaddrs());
    const pconn = await polite.node.dial(server.node.getMultiaddrs());
    let flooding = true;
    const flood = (async () => {
      while (flooding) await Promise.allSettled(Array.from({ length: 20 }, () => ask(fconn)));
    })();
    await sleep(200);
    const started = Date.now();
    const answer = await ask(pconn);
    const took = Date.now() - started;
    flooding = false;
    await flood;
    expect(answer).toEqual({ status: "rejected", reason: "stream peer is not the sending Hub" }); // handled, not refused
    expect(took).toBeLessThan(1_000);
  });
});

describe("seat-ack rate limit", () => {
  it("a flooding peer is dropped; another peer's real request still gets a signed ACK within 1 s", async () => {
    const seed = await peer({ limits: wide });
    let decided = 0;
    stops.push(await registerSeatAckHandler(seed.node, seed.signer, () => { decided++; return { status: "acked", seatBlocksTotal: 1 }; }, {
      limits: { rate: { seatAck: { burst: 2, perSec: 0.1 } } },
    }));
    const flooder = await peer();
    const polite = await peer();
    const fconn = await flooder.node.dial(seed.node.getMultiaddrs());
    const hit = async () => {
      try {
        const s = await fconn.newStream(SAPPS_SEAT_ACK_PROTOCOL);
        s.send(encodeFrame("{}"));
        await readFrame(s, 8 * 1024, AbortSignal.timeout(500)).catch(() => {});
        s.abort(new Error("done"));
      } catch {
        /* dropped */
      }
    };
    await Promise.all(Array.from({ length: 60 }, hit));
    const client = createSeatAckClient(polite.node, polite.signer, { did: seed.did, addrs: seed.addrs });
    const started = Date.now();
    await expect(client({ purchaseId: randomUUID(), hubId: randomUUID(), blocks: 1 }, AbortSignal.timeout(5_000))).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(decided).toBe(1); // the flood's junk never reached the decision
  });

  it("a global admit hook that says no stops every peer before the decision runs", async () => {
    const seed = await peer({ limits: wide });
    let decided = 0;
    stops.push(await registerSeatAckHandler(seed.node, seed.signer, () => { decided++; return { status: "acked", seatBlocksTotal: 1 }; }, { admit: () => false }));
    const hub = await peer();
    const client = createSeatAckClient(hub.node, hub.signer, { did: seed.did, addrs: seed.addrs });
    await expect(client({ purchaseId: randomUUID(), hubId: randomUUID(), blocks: 1 }, AbortSignal.timeout(5_000))).rejects.toThrow();
    expect(decided).toBe(0);
  });
});
