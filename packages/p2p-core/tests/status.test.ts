// Signed health report over real libp2p streams: one accept, and the ways a reader or node refuses.
import { describe, it, expect, afterEach } from "vitest";
import { createEventBus } from "../src/messaging/bus.js";
import type { P2PCoreConfig } from "../src/config.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { readFrame, writeFrame } from "../src/network/b2bTransport.js";
import {
  fetchStatus, registerStatusHandler, signStatusReport, StatusError, STATUS_MAX_REPORT_BYTES, STATUS_REFUSAL, SAPPS_STATUS_PROTOCOL,
  StatusRequestSchema, type StatusReport,
} from "../src/network/status.js";
import { createMonitor, statusFetcher } from "../src/network/monitor.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID, type Signer } from "../src/identity/did.js";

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

async function peer() {
  const signer: Signer = keyPairSigner(generateKeyPair());
  const node = await createNode(config(), { identity: signer });
  running.push(node);
  await startNode(node, createEventBus());
  return { signer, did: publicKeyToDID(signer.publicKey), node, addrs: node.getMultiaddrs().map((a) => a.toString()) };
}

async function setup(allowAsker = true) {
  const asker = await peer();
  const server = await peer();
  stops.push(await registerStatusHandler(server.node, server.signer, {
    role: "hub", version: "1.2.3", info: () => ({ mode: "online", queue: 4 }), allow: () => (allowAsker ? [asker.did] : []),
  }));
  return { asker, server, target: { did: server.did, addrs: server.addrs } };
}

/** A node that answers status streams with whatever `build` makes from the request nonce. */
async function fakeServer(build: (nonce: string, signer: Signer) => unknown) {
  const server = await peer();
  await server.node.handle(SAPPS_STATUS_PROTOCOL, async (stream) => {
    const req = StatusRequestSchema.parse(JSON.parse(await readFrame(stream, 512, AbortSignal.timeout(5_000))));
    await writeFrame(stream, JSON.stringify(build(req.nonce, server.signer)));
    await stream.close();
  });
  return server;
}
const body = (nonce: string, at = new Date().toISOString()) => ({ role: "hub" as const, mode: "online" as const, peers: 1, queue: null, uptimeSec: 5, version: "1.0.0", at, nonce });
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof StatusError ? e.code : `other:${String(e)}`));

describe("status report", () => {
  it("accepts: a signed report from the node asked, for this nonce, under 2 KiB", async () => {
    const { asker, server, target } = await setup();
    const r = await fetchStatus(asker.node, target);
    expect(r).toMatchObject({ did: server.did, role: "hub", mode: "online", queue: 4, version: "1.2.3", peers: 1 });
    expect(r.uptimeSec).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(r).length).toBeLessThan(STATUS_MAX_REPORT_BYTES);
  });

  it("refuses a report signed by another key", async () => {
    const asker = await peer();
    const other = keyPairSigner(generateKeyPair());
    const server = await fakeServer((n) => signStatusReport(other, body(n))); // claims the other DID
    expect(await code(fetchStatus(asker.node, { did: server.did, addrs: server.addrs }))).toBe("bad_signature");
  });

  it("refuses a tampered report", async () => {
    const asker = await peer();
    const server = await fakeServer((n, s) => ({ ...signStatusReport(s, body(n)), peers: 999 }));
    expect(await code(fetchStatus(asker.node, { did: server.did, addrs: server.addrs }))).toBe("bad_signature");
  });

  it("refuses an old timestamp", async () => {
    const asker = await peer();
    const server = await fakeServer((n, s) => signStatusReport(s, body(n, new Date(Date.now() - 10 * 60_000).toISOString())));
    expect(await code(fetchStatus(asker.node, { did: server.did, addrs: server.addrs }))).toBe("stale");
  });

  it("refuses a wrong nonce (a replayed report)", async () => {
    const asker = await peer();
    const server = await fakeServer((_n, s) => signStatusReport(s, body("0".repeat(32))));
    expect(await code(fetchStatus(asker.node, { did: server.did, addrs: server.addrs }))).toBe("nonce_mismatch");
  });

  it("an asker not on the allowlist gets the same refusal as a node with an empty list", async () => {
    const { asker, target } = await setup(false);
    expect(await code(fetchStatus(asker.node, target))).toBe("refused");
    // On the wire it is the one fixed frame.
    const stream = await asker.node.dialProtocol((await import("@multiformats/multiaddr")).multiaddr(target.addrs[0]!), SAPPS_STATUS_PROTOCOL);
    await writeFrame(stream, JSON.stringify({ type: "StatusRequest", nonce: "a".repeat(32) }));
    expect(await readFrame(stream, 512, AbortSignal.timeout(5_000))).toBe(STATUS_REFUSAL);
    // A garbage request from a listed asker gets the same frame too.
    const listed = await setup(true);
    const s2 = await listed.asker.node.dialProtocol((await import("@multiformats/multiaddr")).multiaddr(listed.target.addrs[0]!), SAPPS_STATUS_PROTOCOL);
    await writeFrame(s2, JSON.stringify({ type: "nope" }));
    expect(await readFrame(s2, 512, AbortSignal.timeout(5_000))).toBe(STATUS_REFUSAL);
  });

  it("refuses when the peer reached is not the one asked for", async () => {
    const { asker, target } = await setup();
    const impostor = await peer();
    stops.push(await registerStatusHandler(impostor.node, impostor.signer, { role: "hub", version: "1", info: () => ({ mode: "online" }), allow: () => [asker.did] }));
    expect(await code(fetchStatus(asker.node, { did: target.did, addrs: impostor.addrs }))).toBe("wrong_peer");
  });

  it("an unreachable node is 'unreachable'", async () => {
    const asker = await peer();
    const gone = await peer();
    const target = { did: gone.did, addrs: gone.addrs };
    await stopNode(gone.node);
    expect(await code(fetchStatus(asker.node, target, { signal: AbortSignal.timeout(2_000) }))).toBe("unreachable");
  });

  it("a report is far under 2 KiB even with maximum-length fields", () => {
    const s = keyPairSigner(generateKeyPair());
    const r: StatusReport = signStatusReport(s, { role: "seednode", mode: "island", peers: 1_000_000, queue: 100_000_000, uptimeSec: 9_999_999_999, version: "v".repeat(32), at: new Date().toISOString(), nonce: "f".repeat(32) });
    expect(JSON.stringify(r).length).toBeLessThan(STATUS_MAX_REPORT_BYTES);
  });

  it("a monitor over real nodes sees one up, then down after the node stops", async () => {
    const { asker, target, server } = await setup();
    const monitor = createMonitor({ targets: [target], fetch: statusFetcher(asker.node), pollTimeoutMs: 1_500, missThreshold: 2 });
    await monitor.pollOnce();
    expect(monitor.stateOf(server.did)).toBe("up");
    await stopNode(server.node);
    await monitor.pollOnce();
    await monitor.pollOnce();
    expect(monitor.stateOf(server.did)).toBe("down");
  });
});