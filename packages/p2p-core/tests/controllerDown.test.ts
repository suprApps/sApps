// The mesh does not need the health bot. Three real Hubs, a bot that polls them, then the bot is
// stopped: B2B messages, presence and a Hub restart all keep working, and no Hub reports an error.
import { describe, it, expect, afterEach } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { createEventBus, type EventBus } from "../src/messaging/bus.js";
import { send, type DispatchContext } from "../src/messaging/dispatch.js";
import { MemoryReplayGuard } from "../src/messaging/replayGuard.js";
import { initOutboundQueue, pendingCount } from "../src/messaging/outboundQueue.js";
import type { P2PCoreConfig } from "../src/config.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { createLibp2pTransport, registerB2BHandler } from "../src/network/b2bTransport.js";
import { registerStatusHandler, fetchStatus } from "../src/network/status.js";
import { createMonitor, statusFetcher } from "../src/network/monitor.js";
import { startPresence, type Presence } from "../src/network/presence.js";
import { findPeer } from "../src/network/discovery.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID, type Signer } from "../src/identity/did.js";
import type { B2BTransaction } from "@sapps/shared-schemas";

const config = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_500, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(40);
  }
};

const PRESENCE_MS = 200;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await Promise.resolve(c()).catch(() => {});
});

const newSigner = () => {
  const signer: Signer = keyPairSigner(generateKeyPair());
  return { signer, did: publicKeyToDID(signer.publicKey) };
};

/** A Hub that can be stopped and started again with the same DID and the same port. */
async function makeHub(allow: () => string[], errors: unknown[]) {
  const { signer, did } = newSigner();
  const db = new Database(":memory:");
  initOutboundQueue(db);
  const hub = {
    signer, did, db, errors,
    cfg: config(),
    bus: createEventBus() as EventBus,
    node: null as unknown as HubNode,
    received: [] as B2BTransaction[],
    presence: null as Presence | null,
    stops: [] as Array<() => Promise<void> | void>,
    async up() {
      hub.bus = createEventBus();
      hub.bus.on("B2BMessageReceived", (e) => hub.received.push(e as never));
      hub.bus.on("BusError", (e) => errors.push(`bus:${String(e.event)}: ${String(e.error)}`));
      hub.node = await createNode(hub.cfg, { identity: signer });
      await startNode(hub.node, hub.bus);
      // Keep the port, so a restarted Hub is found at the address its peers already have.
      hub.cfg = config({ listenAddrs: [hub.node.getMultiaddrs().map(String).find((a) => a.includes("127.0.0.1"))!.replace(/\/p2p\/.*$/, "")] });
      hub.stops.push(await registerB2BHandler(hub.node, { bus: hub.bus, hubDid: did, replayGuard: new MemoryReplayGuard() }));
      hub.stops.push(await registerStatusHandler(hub.node, signer, {
        role: "hub", version: "1.0.0", info: () => ({ mode: "online", queue: pendingCount(db) }), allow,
        limits: { rate: { status: { burst: 1_000, perSec: 1_000 } } }, onError: (e) => errors.push(e),
      }));
      hub.presence = startPresence({
        node: hub.node, bus: hub.bus, signer, config: hub.cfg, intervalMs: PRESENCE_MS, retryDelayMs: 50,
        profile: { hubId: randomUUID(), vertical: "Farm", name: `Hub ${did.slice(-6)}`, capabilities: ["P2P"], status: "active" },
      });
      hub.stops.push(() => hub.presence?.stop());
    },
    async down() {
      for (const s of hub.stops.splice(0).reverse()) await Promise.resolve(s()).catch(() => {});
      await stopNode(hub.node);
    },
    addrs: () => hub.node.getMultiaddrs().map(String),
  };
  await hub.up();
  cleanups.push(() => hub.down());
  return hub;
}
type Hub = Awaited<ReturnType<typeof makeHub>>;

const tx = (from: Hub, to: Hub, n: number): B2BTransaction => ({
  "@context": "https://sApps.io/vocab/v1", type: "B2BTransaction", transactionId: randomUUID(), fromHub: from.did, toHub: to.did,
  vertical: "Farm", module: "P2P", payload: { n }, signedBy: `${from.did}#${from.did.slice("did:key:".length)}`, timestamp: new Date().toISOString(),
});
/** Send over libp2p to `to`, dialling whatever address `to` has right now. */
function ctxFor(from: Hub, to: Hub): DispatchContext {
  const transport = createLibp2pTransport(from.node, from.cfg, from.bus, { ackTimeoutMs: 3_000, connectContext: { resolve: async () => to.addrs() } });
  return { signer: from.signer, db: from.db, bus: from.bus, transport };
}
const sendOne = (from: Hub, to: Hub, n: number) => send(to.did, tx(from, to, n), ctxFor(from, to));

describe("the mesh keeps working with the health bot stopped", () => {
  it("delivers 100 of 100 B2B messages, keeps announcing, survives a Hub restart, shows no error, and a second bot still reads status", async () => {
    const errors: unknown[] = [];
    const bot1 = newSigner();
    const bot2 = newSigner();
    const allow = () => [bot1.did, bot2.did];
    const hubs = [await makeHub(allow, errors), await makeHub(allow, errors), await makeHub(allow, errors)];
    for (const a of hubs) for (const b of hubs) if (a !== b) await a.node.dial(b.node.getMultiaddrs());
    // The bot's key is the one on the allowlist: rebuild the bot with bot1's signer.
    const bot = await (async () => {
      const node = await createNode(config(), { identity: bot1.signer });
      await startNode(node, createEventBus());
      const monitor = createMonitor({
        targets: hubs.map((h) => ({ did: h.did, addrs: h.addrs() })), fetch: statusFetcher(node), intervalMs: 100, pollTimeoutMs: 2_000, missThreshold: 2,
      });
      return { node, monitor };
    })();
    cleanups.push(async () => { bot.monitor.stop(); await stopNode(bot.node); });

    // 2. The bot sees all 3 up.
    bot.monitor.start();
    await until(() => bot.monitor.health().every((h) => h.state === "up"));
    expect(bot.monitor.health().map((h) => h.state)).toEqual(["up", "up", "up"]);

    // Presence works while the bot is up: remember what Hub 0 last announced.
    await until(async () => (await findPeer(hubs[1]!.node, hubs[0]!.did, { timeoutMs: 1_500 })) !== null);
    const before = (await findPeer(hubs[1]!.node, hubs[0]!.did, { timeoutMs: 1_500 }))!.publishedAt;

    // 3. Stop the bot: its monitor and its node.
    bot.monitor.stop();
    await stopNode(bot.node);
    await sleep(100);
    errors.length = 0; // only what happens from here on counts

    // 4a. 100 signed messages across the 6 ordered pairs, at most 10 at a time.
    const pairs = hubs.flatMap((a) => hubs.filter((b) => b !== a).map((b) => [a, b] as const));
    const jobs = Array.from({ length: 100 }, (_, i) => ({ from: pairs[i % 6]![0], to: pairs[i % 6]![1], n: i }));
    let delivered = 0;
    const next = { i: 0 };
    await Promise.all(Array.from({ length: 10 }, async () => {
      for (let j = next.i++; j < jobs.length; j = next.i++) {
        const r = await sendOne(jobs[j]!.from, jobs[j]!.to, jobs[j]!.n);
        if (r.delivered) delivered++;
      }
    }));
    expect(delivered).toBe(100);
    expect(hubs.reduce((sum, h) => sum + h.received.length, 0)).toBe(100);
    for (const h of hubs) expect(pendingCount(h.db)).toBe(0);
    expect(new Set(hubs.flatMap((h) => h.received.map((m) => m.transactionId))).size).toBe(100); // each exactly once
    console.log(`controller-down: delivered ${delivered} of 100`);

    // 4b. Presence still runs on its own timer: Hub 0 announces a newer record with no bot around.
    await until(async () => {
      const r = await findPeer(hubs[1]!.node, hubs[0]!.did, { timeoutMs: 1_500 });
      return r !== null && Date.parse(r.publishedAt) > Date.parse(before);
    }, 8_000);

    // 5a. Bot gone, mesh busy: not one error on any Hub.
    expect(errors).toEqual([]);

    // 4c. Restart one Hub: it rejoins and sends and receives again.
    const [a, b, c] = hubs as [Hub, Hub, Hub];
    await c.down();
    await c.up();
    await Promise.all([c.node.dial(a.node.getMultiaddrs()), c.node.dial(b.node.getMultiaddrs())]);
    expect((await sendOne(a, c, 1000)).delivered).toBe(true);
    expect((await sendOne(c, b, 1001)).delivered).toBe(true);
    expect(c.received.some((m) => (m.payload as { n: number }).n === 1000)).toBe(true);
    expect(b.received.some((m) => (m.payload as { n: number }).n === 1001)).toBe(true);

    // 6. A second allowed bot still reads status, from every Hub, while the first bot is down.
    const node2 = await createNode(config(), { identity: bot2.signer });
    await startNode(node2, createEventBus());
    cleanups.push(() => stopNode(node2));
    for (const h of hubs) {
      const report = await fetchStatus(node2, { did: h.did, addrs: h.addrs() }, { signal: AbortSignal.timeout(3_000) });
      expect(report).toMatchObject({ did: h.did, role: "hub", mode: "online" });
    }

    // 5b. The restart may make a presence lookup of the restarting Hub time out. That is the restart,
    // not the bot. Anything else, and anything from the status handler, fails the test.
    expect(errors.filter((e) => !/^bus:presence: TimeoutError/.test(String(e)))).toEqual([]);
  }, 60_000);
});
