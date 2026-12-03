// REQ-P2P-013: when a peer comes back after island mode, emit PeerReconnected and drain the queue, oldest first.
import { describe, it, expect, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { createEventBus, type EventBus } from "../src/messaging/bus.js";
import { send, startDrainLoop, drainNow, type DispatchContext, type TransportFn } from "../src/messaging/dispatch.js";
import { initOutboundQueue, pendingCount, getQueueItemsByStatus } from "../src/messaging/outboundQueue.js";
import type { P2PCoreConfig } from "../src/config.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID, type Signer } from "../src/identity/did.js";
import type { B2BTransaction } from "@sapps/shared-schemas";

const config = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"],
  bootstrapPeers: [],
  iceServers: [],
  seednodeEndpoints: [],
  dhtMode: "server",
  natTimeouts: { stunMs: 3_000, turnMs: 5_000, seednodeMs: 10_000 },
  bootstrapTimeoutMs: 300,
  reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 3_000,
  peerCacheTTLHours: 72,
  outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

const until = async (check: () => boolean | Promise<boolean>, ms = 8_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Queue and drain, without a network ──────────────────────────────────────

const MAKER = "did:key:z6MkqRYqQiSgvZQdnBytw86Qbs2ZWUkGv22od935YF4s8M7V";
const SHOP = "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";

function hub(transport: TransportFn) {
  const signer = keyPairSigner(generateKeyPair());
  const did = publicKeyToDID(signer.publicKey);
  const db = new Database(":memory:");
  initOutboundQueue(db);
  const bus = createEventBus();
  const ctx: DispatchContext = { signer, db, bus, transport };
  const tx = (to: string, n: number): B2BTransaction => ({
    "@context": "https://sApps.io/vocab/v1", type: "B2BTransaction", transactionId: randomUUID(), fromHub: did, toHub: to,
    vertical: "Farm", module: "P2P", payload: { n }, signedBy: `${did}#${did.slice("did:key:".length)}`, timestamp: new Date().toISOString(),
  });
  return { ctx, db, bus, tx, did };
}

/** A transport that records what it delivers, and can be switched off. */
function wire() {
  const delivered: Array<{ to: string; n: number }> = [];
  const state = { up: false, failFor: new Set<string>(), delayMs: 0 };
  const transport: TransportFn = async (to, json) => {
    if (state.delayMs) await sleep(state.delayMs);
    if (!state.up || state.failFor.has(to)) throw new Error("peer unreachable");
    const env = JSON.parse(json) as { payload: string };
    delivered.push({ to, n: (JSON.parse(env.payload) as { payload: { n: number } }).payload.n });
  };
  return { delivered, state, transport };
}

describe("draining the outbound queue after a reconnect", () => {
  it("sends the queued messages oldest first, then reports the queue empty", async () => {
    const w = wire();
    const h = hub(w.transport);
    const drained = vi.fn();
    h.bus.on("OutboundQueueDrained", drained);
    for (const n of [1, 2, 3, 4, 5]) await send(MAKER, h.tx(MAKER, n), h.ctx);
    expect(pendingCount(h.db)).toBe(5);

    startDrainLoop(h.ctx);
    w.state.up = true;
    h.bus.emit("PeerReconnected", { peerId: "peer-a" });
    await until(() => pendingCount(h.db) === 0);

    expect(w.delivered.map((d) => d.n)).toEqual([1, 2, 3, 4, 5]);
    expect(drained).toHaveBeenCalledWith({ count: 5 });
  });

  it("a message that failed and is waiting out its retry delay is tried again at once on reconnect", async () => {
    const w = wire();
    const h = hub(w.transport);
    await send(MAKER, h.tx(MAKER, 1), h.ctx);
    await drainNow(h.ctx); // fails once: now backing off for seconds
    const [row] = getQueueItemsByStatus(h.db, "pending");
    expect(row!.nextRetryAt).toBeGreaterThan(Date.now() + 500);

    w.state.up = true;
    expect((await drainNow(h.ctx)).delivered).toBe(0); // a plain drain respects the delay
    startDrainLoop(h.ctx);
    h.bus.emit("PeerReconnected", { peerId: "p" });
    await until(() => pendingCount(h.db) === 0);
    expect(w.delivered.map((d) => d.n)).toEqual([1]);
  });

  it("a newer message never overtakes an older one to the same Hub, but other Hubs are not held up", async () => {
    const w = wire();
    const h = hub(w.transport);
    await send(MAKER, h.tx(MAKER, 1), h.ctx); // older, to MAKER
    await send(MAKER, h.tx(MAKER, 2), h.ctx); // newer, to MAKER
    await send(SHOP, h.tx(SHOP, 3), h.ctx); //   to someone else
    w.state.up = true;
    w.state.failFor.add(MAKER); // MAKER still unreachable, SHOP is fine

    startDrainLoop(h.ctx);
    h.bus.emit("PeerReconnected", { peerId: "p" });
    await until(() => w.delivered.length === 1);
    await sleep(50);
    expect(w.delivered).toEqual([{ to: SHOP, n: 3 }]); // message 2 did not jump ahead of message 1
    const pending = getQueueItemsByStatus(h.db, "pending");
    expect(pending).toHaveLength(2);
    const second = pending.find((r) => JSON.parse(r.message).payload.n === 2)!;
    const first = pending.find((r) => JSON.parse(r.message).payload.n === 1)!;
    expect(first.attempt).toBe(1); // the failed send counted
    expect(second.attempt).toBe(0); // the one held back was not tried, so it used no attempt

    w.state.failFor.clear();
    h.bus.emit("PeerReconnected", { peerId: "p" });
    await until(() => pendingCount(h.db) === 0);
    expect(w.delivered.filter((d) => d.to === MAKER).map((d) => d.n)).toEqual([1, 2]);
  });

  it("two reconnects at once never send a message twice", async () => {
    const w = wire();
    w.state.delayMs = 20;
    const h = hub(w.transport);
    for (const n of [1, 2, 3, 4]) await send(MAKER, h.tx(MAKER, n), h.ctx);
    w.state.up = true;
    startDrainLoop(h.ctx);
    h.bus.emit("PeerReconnected", { peerId: "a" });
    h.bus.emit("PeerReconnected", { peerId: "b" });
    h.bus.emit("PeerReconnected", { peerId: "c" });
    await until(() => pendingCount(h.db) === 0);
    await sleep(150);
    expect(w.delivered.map((d) => d.n)).toEqual([1, 2, 3, 4]);
  });

  it("a reconnect with nothing queued does nothing, and a transport that is still down loses nothing", async () => {
    const w = wire();
    const h = hub(w.transport);
    const complete = vi.fn();
    h.bus.on("QueueDrainComplete", complete);
    startDrainLoop(h.ctx);
    h.bus.emit("PeerReconnected", { peerId: "p" });
    await sleep(50);
    expect(complete).not.toHaveBeenCalled();

    await send(MAKER, h.tx(MAKER, 1), h.ctx);
    h.bus.emit("PeerReconnected", { peerId: "p" }); // peer reported up but transport still failing
    await sleep(100);
    expect(pendingCount(h.db)).toBe(1);
    expect(w.delivered).toEqual([]);
  });

  it("stopping the drain loop stops it listening", async () => {
    const w = wire();
    const h = hub(w.transport);
    await send(MAKER, h.tx(MAKER, 1), h.ctx);
    w.state.up = true;
    const stop = startDrainLoop(h.ctx);
    stop();
    h.bus.emit("PeerReconnected", { peerId: "p" });
    await sleep(100);
    expect(w.delivered).toEqual([]);
  });
});

// ── Detecting the reconnect on a real node ──────────────────────────────────

const running: HubNode[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((n) => stopNode(n)));
});

/** A peer that can be stopped and started again on the same address and identity. */
async function restartablePeer() {
  const signer: Signer = keyPairSigner(generateKeyPair());
  const first = await createNode(config(), { identity: signer });
  await startNode(first, createEventBus());
  const addr = first.getMultiaddrs().find((a) => a.toString().includes("127.0.0.1"))!.toString();
  const listen = addr.replace(/\/p2p\/.*$/, "");
  await stopNode(first);
  let current: HubNode | null = null;
  return {
    addr,
    peerId: first.peerId.toString(),
    async up() {
      current = await createNode(config({ listenAddrs: [listen] }), { identity: signer });
      running.push(current);
      await startNode(current, createEventBus());
      return current;
    },
    async down() {
      if (current) await stopNode(current);
    },
  };
}

async function islandNode(bus: EventBus, over: Partial<P2PCoreConfig>) {
  const modes: string[] = [];
  bus.on("NodeReady", (e) => modes.push(e.mode));
  const node = await createNode(config(over));
  running.push(node);
  await startNode(node, bus);
  return { node, modes };
}

describe("reconnect detection on a real node", () => {
  it("emits PeerReconnected once when the bootstrap peer comes up after island mode", async () => {
    const peer = await restartablePeer();
    const bus = createEventBus();
    const reconnected = vi.fn();
    bus.on("PeerReconnected", reconnected);
    const { modes } = await islandNode(bus, { bootstrapPeers: [peer.addr] });
    expect(modes).toEqual(["island"]);
    await sleep(400);
    expect(reconnected).not.toHaveBeenCalled(); // still alone: nothing to report

    await peer.up();
    await until(() => reconnected.mock.calls.length > 0);
    await sleep(500); // keep watching: it must not repeat
    expect(reconnected).toHaveBeenCalledTimes(1);
    expect(reconnected).toHaveBeenCalledWith({ peerId: peer.peerId });
  });

  it("does not announce a reconnect for a node that started online", async () => {
    const peer = await restartablePeer();
    await peer.up();
    const bus = createEventBus();
    const reconnected = vi.fn();
    bus.on("PeerReconnected", reconnected);
    const { modes } = await islandNode(bus, { bootstrapPeers: [peer.addr] });
    expect(modes).toEqual(["online"]);
    await sleep(500);
    expect(reconnected).not.toHaveBeenCalled();
  });

  it("a stranger connecting to an island node is not a reconnect", async () => {
    const bus = createEventBus();
    const reconnected = vi.fn();
    bus.on("PeerReconnected", reconnected);
    const { node } = await islandNode(bus, {});
    const stranger = await createNode(config());
    running.push(stranger);
    await startNode(stranger, createEventBus());
    await stranger.dial(node.getMultiaddrs());
    await sleep(500);
    expect(node.getConnections()).toHaveLength(1);
    expect(reconnected).not.toHaveBeenCalled();
  });

  it("losing the peer is reported, and the next return is a new reconnect", async () => {
    const peer = await restartablePeer();
    await peer.up();
    const bus = createEventBus();
    const events: string[] = [];
    bus.on("PeerReconnected", () => events.push("up"));
    bus.on("PeerDisconnected", () => events.push("down"));
    await islandNode(bus, { bootstrapPeers: [peer.addr] }); // starts online: no 'up'

    await peer.down();
    await until(() => events.includes("down"));
    await peer.up();
    await until(() => events.includes("up"));
    expect(events).toEqual(["down", "up"]);
  });

  it("stopping the node stops the retry timer", async () => {
    const peer = await restartablePeer();
    const bus = createEventBus();
    const reconnected = vi.fn();
    bus.on("PeerReconnected", reconnected);
    const { node } = await islandNode(bus, { bootstrapPeers: [peer.addr] });
    await stopNode(node);
    await peer.up();
    await sleep(600);
    expect(reconnected).not.toHaveBeenCalled();
  });
});

describe("whole path: island, queue, peer returns, queue drains in order", () => {
  it("messages queued while alone are delivered oldest first once the peer is back", async () => {
    const peer = await restartablePeer();
    const w = wire();
    const h = hub(w.transport);
    startDrainLoop(h.ctx);
    const events: string[] = [];
    h.bus.on("PeerReconnected", () => events.push("PeerReconnected"));
    h.bus.on("OutboundQueueDrained", (e) => events.push(`drained:${e.count}`));

    const { modes } = await islandNode(h.bus, { bootstrapPeers: [peer.addr] });
    expect(modes).toEqual(["island"]);

    for (const n of [1, 2, 3]) await send(MAKER, h.tx(MAKER, n), h.ctx); // local work goes on
    expect(pendingCount(h.db)).toBe(3);

    w.state.up = true; // the transport works once the peer is back
    await peer.up();
    await until(() => pendingCount(h.db) === 0);
    expect(w.delivered.map((d) => d.n)).toEqual([1, 2, 3]);
    expect(events).toEqual(["PeerReconnected", "drained:3"]);
  });
});
