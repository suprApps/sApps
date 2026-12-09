// The Seednode role as a circuit relay (createNode with `relayServer`, as startSeednode does): three real libp2p nodes in one process (Seednode, Hub, client).
// The Hub listens on nothing except its slot on the Seednode, so the client has no direct path to it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { peerIdFromString } from "@libp2p/peer-id";
import type { Connection, Stream } from "@libp2p/interface";
import { multiaddr } from "@multiformats/multiaddr";
import { InvalidRelayLimits, MIN_RELAY_DATA_LIMIT_BYTES, parseRelayLimits, waitForRelayReservation } from "../src/network/relay.js";
import { MAX_ENVELOPE_BYTES } from "../src/messaging/dispatch.js";
import { SAPPS_B2B_PROTOCOL, connect, peerIdFromDid } from "../src/network/nat.js";
import { readFrame, writeFrame } from "../src/network/b2bTransport.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { createEventBus } from "../src/messaging/bus.js";
import type { P2PCoreConfig } from "../src/config.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "../src/identity/did.js";

const BULK = "/test/bulk/1.0.0";
const LIMIT = MIN_RELAY_DATA_LIMIT_BYTES; // the smallest the config allows: a 1 MiB envelope still fits

const network = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: [], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "client",
  natTimeouts: { stunMs: 300, turnMs: 100, seednodeMs: 5_000 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 60_000,
  dhtQueryTimeoutMs: 500, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

let seed: HubNode;
let seedAddr: string;
let hub: HubNode;
let hubDid: string;
let client: HubNode;
let clientPeerId: string;
const seenPeers: string[] = [];
let bulkBytes = 0;
let bulkDone: Promise<void>;
let bulkResolve: () => void;

async function makeNode(over: Partial<P2PCoreConfig>, reserve = false) {
  const signer = keyPairSigner(generateKeyPair());
  const node = await createNode(network(over), { identity: signer, reserveOnSeednodes: reserve });
  await startNode(node, createEventBus());
  return { node, did: publicKeyToDID(signer.publicKey) };
}

beforeAll(async () => {
  seed = await createNode(network({ listenAddrs: ["/ip4/127.0.0.1/tcp/0"], dhtMode: "server" }), {
    relayServer: { dataLimitBytes: LIMIT, durationLimitMs: 60_000 },
  });
  await startNode(seed, createEventBus());
  seedAddr = seed.getMultiaddrs().map((a) => a.toString()).find((a) => a.includes("/tcp/"))!;

  // The Hub has no listen address of its own: its only way in is the slot on the Seednode.
  const h = await makeNode({ seednodeEndpoints: [seedAddr] }, true);
  hub = h.node;
  hubDid = h.did;
  await waitForRelayReservation(hub, 5_000);
  // Read one frame and answer with its length (like a B2B ack: big request, small reply), and record who the Noise handshake says the caller is.
  await hub.handle(SAPPS_B2B_PROTOCOL, async (stream: Stream, connection: Connection) => {
    seenPeers.push(connection.remotePeer.toString());
    try {
      await writeFrame(stream, JSON.stringify({ status: "accepted", bytes: (await readFrame(stream, MAX_ENVELOPE_BYTES + 1024, AbortSignal.timeout(10_000))).length }));
    } finally {
      await stream.close().catch(() => {});
    }
  }, { runOnLimitedConnection: true });
  bulkDone = new Promise((r) => { bulkResolve = r; });
  await hub.handle(BULK, async (stream: Stream) => {
    try {
      for await (const chunk of stream) bulkBytes += chunk.byteLength;
    } catch { /* the relay cut the circuit */ }
    bulkResolve();
  }, { runOnLimitedConnection: true });

  const c = await makeNode({ seednodeEndpoints: [seedAddr] });
  client = c.node;
  clientPeerId = client.peerId.toString();
}, 60_000);

afterAll(async () => {
  for (const n of [client, hub]) if (n) await stopNode(n);
  if (seed) await stopNode(seed);
});

describe("relay limits config", () => {
  it("fills safe defaults and keeps the data limit above one envelope", () => {
    const d = parseRelayLimits({});
    expect(d.dataLimitBytes).toBeGreaterThan(MAX_ENVELOPE_BYTES);
    expect(d).toMatchObject({ maxReservations: 64, durationLimitMs: 120_000, reservationTtlMs: 3_600_000 });
  });
  it("refuses a data limit below one envelope, and unknown fields", () => {
    expect(() => parseRelayLimits({ dataLimitBytes: 131_072 })).toThrow(InvalidRelayLimits);
    expect(() => parseRelayLimits({ maxReservations: 0 })).toThrow(InvalidRelayLimits);
    expect(() => parseRelayLimits({ surprise: 1 })).toThrow(InvalidRelayLimits);
  });
});

describe("client reaches the Hub through the Seednode", () => {
  it("the Hub advertises only a circuit address, and the client cannot dial it directly", async () => {
    const addrs = hub.getMultiaddrs().map((a) => a.toString());
    expect(addrs.length).toBeGreaterThan(0);
    expect(addrs.every((a) => a.includes("/p2p-circuit"))).toBe(true);
    expect(addrs[0]).toContain(seed.peerId.toString());
    await expect(client.dial(peerIdFromString(hub.peerId.toString()), { signal: AbortSignal.timeout(1_000) })).rejects.toBeTruthy();
  });

  it("connect() by DID gets through on the Seednode step, and the Hub sees the client's peer id", async () => {
    const bus = createEventBus();
    const link = await connect(client, hubDid, network({ seednodeEndpoints: [seedAddr] }), { bus });
    expect(link?.via).toBe("seednode");
    const text = JSON.stringify({ hello: "hub", pad: "x".repeat(MAX_ENVELOPE_BYTES - 64) }); // about one full envelope
    await writeFrame(link!.stream, text);
    const answer = await readFrame(link!.stream, MAX_ENVELOPE_BYTES + 1024, AbortSignal.timeout(10_000));
    expect(JSON.parse(answer)).toEqual({ status: "accepted", bytes: text.length });
    expect(seenPeers).toContain(clientPeerId);
    const relayed = client.getConnections(peerIdFromString(peerIdFromDid(hubDid)));
    expect(relayed.length).toBeGreaterThan(0);
    expect(relayed.every((c) => c.limits !== undefined && c.remoteAddr.toString().includes("/p2p-circuit"))).toBe(true);
    await link!.stream.close().catch(() => {});
  });

  it("refuses a relayed connection that reached a different peer than the DID asked for", async () => {
    const other = keyPairSigner(generateKeyPair());
    const otherDid = publicKeyToDID(other.publicKey);
    const failures: string[] = [];
    const bus = createEventBus();
    bus.on("NATTraversalFailed", (e) => failures.push(e.reason));
    // The seednode step dials the REAL Hub, but the caller asked for another DID.
    const toHub = (_t: unknown, signal: AbortSignal) => client.dial(multiaddr(`${seedAddr}/p2p-circuit/p2p/${hub.peerId.toString()}`), { signal });
    const never = () => Promise.reject(new Error("not used"));
    const link = await connect(client, otherDid, network(), {
      bus, resolve: async () => [], dialers: { stun: never, turn: never, seednode: toHub },
    });
    expect(link).toBeNull();
    expect(failures.join(" ")).toContain("WrongPeer");
  });

  it("cuts a payload that is over the circuit data limit", async () => {
    const conn = await client.dial(multiaddr(`${seedAddr}/p2p-circuit/p2p/${hub.peerId.toString()}`), { signal: AbortSignal.timeout(5_000) });
    const stream = await conn.newStream(BULK, { runOnLimitedConnection: true });
    const chunk = new Uint8Array(64 * 1024);
    const total = 3 * 1024 * 1024;
    let sent = 0;
    try {
      while (sent < total) {
        if (!stream.send(chunk)) await stream.onDrain({ signal: AbortSignal.timeout(5_000) });
        sent += chunk.byteLength;
      }
      await stream.close();
    } catch { /* the circuit was cut under us */ }
    await Promise.race([bulkDone, new Promise((_, rej) => setTimeout(() => rej(new Error("hub never saw the stream end")), 10_000))]);
    expect(bulkBytes).toBeGreaterThan(0);
    expect(bulkBytes).toBeLessThanOrEqual(LIMIT);
    expect(bulkBytes).toBeLessThan(total);
  });
});
