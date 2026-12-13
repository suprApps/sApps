// Spec rule "Hub renews ... re-reserves": after its Seednode connection drops, a Hub gets its slot back.
// Real libp2p nodes in one process: a Seednode (relay server) and a Hub that reserves a slot on it.
import { afterEach, describe, expect, it } from "vitest";
import { relayAddrs, waitForRelayReservation } from "../src/network/relay.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { createEventBus } from "../src/messaging/bus.js";
import type { P2PCoreConfig } from "../src/config.js";

const network = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: [], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "client",
  natTimeouts: { stunMs: 300, turnMs: 100, seednodeMs: 5_000 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 60_000,
  dhtQueryTimeoutMs: 500, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

const nodes: HubNode[] = [];
afterEach(async () => {
  while (nodes.length) await stopNode(nodes.pop()!).catch(() => {});
});

describe("relay slot renewal", () => {
  it("re-reserves the slot and lists /p2p-circuit and /p2p-circuit/webrtc again after the Seednode connection is closed", async () => {
    const seed = await createNode(network({ listenAddrs: ["/ip4/127.0.0.1/tcp/0"], dhtMode: "server" }), { relayServer: {} });
    nodes.push(seed);
    await startNode(seed, createEventBus());
    const seedAddr = seed.getMultiaddrs().map((a) => a.toString()).find((a) => a.includes("/tcp/"))!;

    const hub = await createNode(network({ seednodeEndpoints: [seedAddr] }), { reserveOnSeednodes: true });
    nodes.push(hub);
    await startNode(hub, createEventBus(), { relayCheckMs: 500 });
    const before = await waitForRelayReservation(hub, 5_000);
    expect(before.some((a) => a.includes("/p2p-circuit/p2p/"))).toBe(true);

    // Kill the link from the Seednode's side, as a proxy dropping the WebSocket would.
    await Promise.all(seed.getConnections(hub.peerId).map((c) => c.close()));
    const gone = Date.now() + 3_000;
    while (relayAddrs(hub).length > 0 && Date.now() < gone) await new Promise((r) => setTimeout(r, 25));
    expect(relayAddrs(hub)).toEqual([]); // the library drops the slot; without the keeper it stays at 0

    const after = await waitForRelayReservation(hub, 5_000);
    expect(after.some((a) => a.includes("/p2p-circuit/p2p/"))).toBe(true);
    const deadline = Date.now() + 2_000;
    while (!relayAddrs(hub).some((a) => a.includes("/p2p-circuit/webrtc")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    expect(relayAddrs(hub).some((a) => a.includes("/p2p-circuit/webrtc"))).toBe(true);
  }, 20_000);
});
