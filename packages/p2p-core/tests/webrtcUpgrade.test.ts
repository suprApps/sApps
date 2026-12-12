// Two Hubs that met through the Seednode relay upgrade to a direct WebRTC link (loopback only).
// Neither Hub has a direct listen address: the only way in is its slot on the Seednode.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Connection, Stream } from "@libp2p/interface";
import { multiaddr } from "@multiformats/multiaddr";
import { generateKeyPair as generateLibp2pKey } from "@libp2p/crypto/keys";
import { peerIdFromPrivateKey } from "@libp2p/peer-id";
import { MAX_ENVELOPE_BYTES } from "../src/messaging/dispatch.js";
import { SAPPS_B2B_PROTOCOL, connect } from "../src/network/nat.js";
import { readFrame, writeFrame } from "../src/network/b2bTransport.js";
import { webrtcCircuitListenAddr, waitForRelayReservation } from "../src/network/relay.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { createEventBus } from "../src/messaging/bus.js";
import type { P2PCoreConfig } from "../src/config.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "../src/identity/did.js";

const network = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: [], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "client",
  natTimeouts: { stunMs: 300, turnMs: 100, seednodeMs: 5_000 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 60_000,
  dhtQueryTimeoutMs: 500, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

let seed: HubNode;
let seedAddr: string;
let hubA: HubNode;
let hubB: HubNode;
const seenOn: Connection[] = [];

async function makeHub(): Promise<HubNode> {
  const node = await createNode(network({ seednodeEndpoints: [seedAddr] }), { identity: keyPairSigner(generateKeyPair()), reserveOnSeednodes: true });
  await startNode(node, createEventBus());
  await waitForRelayReservation(node, 5_000);
  return node;
}

async function ackOver(conn: Connection): Promise<unknown> {
  const stream = await conn.newStream(SAPPS_B2B_PROTOCOL, { runOnLimitedConnection: true });
  const text = JSON.stringify({ hello: "hub-b" });
  await writeFrame(stream, text);
  const answer = JSON.parse(await readFrame(stream, MAX_ENVELOPE_BYTES + 1024, AbortSignal.timeout(10_000)));
  await stream.close().catch(() => {});
  return { answer, len: text.length };
}

beforeAll(async () => {
  seed = await createNode(network({ listenAddrs: ["/ip4/127.0.0.1/tcp/0"], dhtMode: "server" }), { relayServer: {} });
  await startNode(seed, createEventBus());
  seedAddr = seed.getMultiaddrs().map((a) => a.toString()).find((a) => a.includes("/tcp/"))!;
  hubA = await makeHub();
  hubB = await makeHub();
  await hubB.handle(SAPPS_B2B_PROTOCOL, async (stream: Stream, connection: Connection) => {
    seenOn.push(connection);
    try {
      const frame = await readFrame(stream, MAX_ENVELOPE_BYTES + 1024, AbortSignal.timeout(10_000));
      await writeFrame(stream, JSON.stringify({ status: "accepted", bytes: frame.length }));
    } finally {
      await stream.close().catch(() => {});
    }
  }, { runOnLimitedConnection: true });
}, 60_000);

afterAll(async () => {
  for (const n of [hubA, hubB]) if (n) await stopNode(n);
  if (seed) await stopNode(seed);
});

describe("Hub listens for WebRTC behind its Seednode slot", () => {
  it("adds <seednode>/p2p-circuit/webrtc to the listen addresses", () => {
    expect(webrtcCircuitListenAddr(seedAddr)).toBe(`${seedAddr}/p2p-circuit/webrtc`);
    expect(hubB.getMultiaddrs().some((a) => a.toString().includes("/p2p-circuit/webrtc"))).toBe(true);
  });

  it("a dial through the circuit /webrtc address gives a direct, unlimited link that carries a B2B ack", async () => {
    const target = multiaddr(`${seedAddr}/p2p-circuit/webrtc/p2p/${hubB.peerId.toString()}`);
    const conn = await hubA.dial(target, { signal: AbortSignal.timeout(20_000) });
    expect(conn.remotePeer.equals(hubB.peerId)).toBe(true);
    expect(conn.limits).toBeUndefined();
    expect(conn.remoteAddr.toString()).toContain("/webrtc");
    const { answer, len } = (await ackOver(conn)) as { answer: unknown; len: number };
    expect(answer).toEqual({ status: "accepted", bytes: len });
    expect(seenOn.some((c) => c.limits === undefined && c.remoteAddr.toString().includes("/webrtc"))).toBe(true);
  }, 30_000);

  it("connect() by DID completes a peer-store style `<seednode>/p2p-circuit/webrtc` address with the target peer", async () => {
    for (const c of hubA.getConnections(hubB.peerId)) await c.close();
    const bus = createEventBus();
    const failures: string[] = [];
    bus.on("NATTraversalFailed", (e) => failures.push(e.reason));
    // The peer store keeps relay addresses without the target's /p2p/<id>; dialed as-is it would reach the Seednode.
    const link = await connect(hubA, publicKeyToDID(hubB.peerId.publicKey!.raw), network({ seednodeEndpoints: [seedAddr], natTimeouts: { stunMs: 10_000, turnMs: 100, seednodeMs: 5_000 } }), {
      bus, resolve: async () => [`${seedAddr}/p2p-circuit/webrtc`],
    });
    expect(failures).toEqual([]);
    expect(link?.via).toBe("stun");
    await writeFrame(link!.stream, "{}");
    expect(JSON.parse(await readFrame(link!.stream, 1024, AbortSignal.timeout(10_000)))).toEqual({ status: "accepted", bytes: 2 });
    await link!.stream.close().catch(() => {});
  }, 30_000);

  it("when the WebRTC dial fails, the relay path still works", async () => {
    // A peer that does not exist: the WebRTC upgrade cannot succeed.
    const ghost = peerIdFromPrivateKey(await generateLibp2pKey("Ed25519"));
    await expect(hubA.dial(multiaddr(`${seedAddr}/p2p-circuit/webrtc/p2p/${ghost.toString()}`), { signal: AbortSignal.timeout(3_000) })).rejects.toBeTruthy();

    for (const c of hubA.getConnections(hubB.peerId)) await c.close();
    const conn = await hubA.dial(multiaddr(`${seedAddr}/p2p-circuit/p2p/${hubB.peerId.toString()}`), { signal: AbortSignal.timeout(10_000) });
    expect(conn.limits).toBeDefined();
    expect(conn.remoteAddr.toString()).toContain("/p2p-circuit");
    const { answer, len } = (await ackOver(conn)) as { answer: unknown; len: number };
    expect(answer).toEqual({ status: "accepted", bytes: len });
  }, 30_000);
});
