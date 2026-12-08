// B2B messages over real libp2p streams: send, receive, acknowledge, and the checks around them.
import { describe, it, expect, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { createEventBus, type EventBus } from "../src/messaging/bus.js";
import { send, startDrainLoop, type DispatchContext } from "../src/messaging/dispatch.js";
import { MemoryReplayGuard } from "../src/messaging/replayGuard.js";
import { initOutboundQueue, pendingCount } from "../src/messaging/outboundQueue.js";
import type { P2PCoreConfig } from "../src/config.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { SAPPS_B2B_PROTOCOL } from "../src/network/nat.js";
import {
  createLibp2pTransport, registerB2BHandler, encodeFrame, readFrame, B2BDeliveryError, type B2BAck,
} from "../src/network/b2bTransport.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID, signPayloadWith, type Signer } from "../src/identity/did.js";
import type { B2BTransaction } from "@sapps/shared-schemas";

const config = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"],
  bootstrapPeers: [],
  iceServers: [],
  seednodeEndpoints: [],
  dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 },
  bootstrapTimeoutMs: 300,
  reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000,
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

const running: HubNode[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((s) => s().catch(() => {})));
  await Promise.all(running.splice(0).map((n) => stopNode(n)));
});

type Hub = ReturnType<typeof makeHub> extends Promise<infer H> ? H : never;

/** A Hub: a libp2p node whose identity is the Hub's own key, plus everything dispatch needs. */
async function makeHub(opts: { listen?: string; bootstrap?: string[]; start?: boolean } = {}) {
  const signer: Signer = keyPairSigner(generateKeyPair());
  const did = publicKeyToDID(signer.publicKey);
  const bus = createEventBus();
  const cfg = config({ listenAddrs: [opts.listen ?? "/ip4/127.0.0.1/tcp/0"], bootstrapPeers: opts.bootstrap ?? [] });
  const node = await createNode(cfg, { identity: signer });
  running.push(node);
  const db = new Database(":memory:");
  initOutboundQueue(db);
  const received: B2BTransaction[] = [];
  const errors: unknown[] = [];
  bus.on("B2BMessageReceived", (e) => received.push(e as never));
  bus.on("BusError", (e) => errors.push(e.error));
  const replayGuard = new MemoryReplayGuard();
  const hub = { signer, did, bus, node, db, cfg, received, errors, replayGuard };
  if (opts.start !== false) await startNode(node, bus);
  return hub;
}

const addrsOf = (h: { node: HubNode }) => h.node.getMultiaddrs().map(String);
const tx = (from: Hub, toDid: string, n = 1): B2BTransaction => ({
  "@context": "https://sApps.io/vocab/v1", type: "B2BTransaction", transactionId: randomUUID(), fromHub: from.did, toHub: toDid,
  vertical: "Farm", module: "P2P", payload: { n }, signedBy: `${from.did}#${from.did.slice("did:key:".length)}`, timestamp: new Date().toISOString(),
});

/** Make `from` able to send to `to` over libp2p. */
function sender(from: Hub, to: Hub, ackTimeoutMs = 2_000): DispatchContext {
  const transport = createLibp2pTransport(from.node, from.cfg, from.bus, { ackTimeoutMs, connectContext: { resolve: async () => addrsOf(to) } });
  return { signer: from.signer, db: from.db, bus: from.bus, transport };
}
async function listen(h: Hub, options?: Parameters<typeof registerB2BHandler>[2]) {
  const stop = await registerB2BHandler(h.node, { bus: h.bus, hubDid: h.did, replayGuard: h.replayGuard }, options);
  stops.push(stop);
  return stop;
}

/** Speak the protocol by hand, as any peer could. */
async function raw(from: Hub, to: Hub, frames: Uint8Array[], waitReply = true): Promise<B2BAck | null> {
  const conn = await from.node.dial(to.node.getMultiaddrs());
  const stream = await conn.newStream(SAPPS_B2B_PROTOCOL);
  for (const f of frames) stream.send(f);
  if (!waitReply) return null;
  try {
    return JSON.parse(await readFrame(stream, 64 * 1024, AbortSignal.timeout(2_000))) as B2BAck;
  } catch {
    return null;
  }
}
const envelopeFor = (signer: Signer, t: B2BTransaction) => JSON.stringify(signPayloadWith(signer, t));

describe("sending and receiving over a libp2p stream", () => {
  it("delivers a signed message: the receiver announces it and the sender is told it was accepted", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b);
    const sent = vi.fn();
    a.bus.on("B2BMessageSent", sent);

    const message = tx(a, b.did, 42);
    const result = await send(b.did, message, sender(a, b));

    expect(result.delivered).toBe(true);
    expect(sent).toHaveBeenCalledWith({ transactionId: message.transactionId, toHub: b.did });
    expect(b.received).toHaveLength(1);
    expect(b.received[0]).toMatchObject({ transactionId: message.transactionId, fromHub: a.did, payload: { n: 42 } });
    expect(pendingCount(a.db)).toBe(0);
  });

  it("many messages in a row all arrive, each once", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b);
    const ctx = sender(a, b);
    for (let n = 1; n <= 10; n++) await send(b.did, tx(a, b.did, n), ctx);
    expect(b.received.map((m) => (m.payload as { n: number }).n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("no handler on the other side: the message is queued, not lost", async () => {
    const a = await makeHub();
    const b = await makeHub(); // running, but not listening for B2B
    const result = await send(b.did, tx(a, b.did), sender(a, b));
    expect(result.delivered).toBe(false);
    expect(pendingCount(a.db)).toBe(1);
    expect(b.received).toEqual([]);
  });

  it("the peer is down: the message is queued", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b);
    await stopNode(b.node);
    const result = await send(b.did, tx(a, b.did), sender(a, b));
    expect(result.delivered).toBe(false);
    expect(pendingCount(a.db)).toBe(1);
  });

  it("after the handler is stopped, new messages are not accepted", async () => {
    const a = await makeHub();
    const b = await makeHub();
    const stop = await listen(b);
    stops.length = 0;
    await send(b.did, tx(a, b.did, 1), sender(a, b));
    await stop();
    expect((await send(b.did, tx(a, b.did, 2), sender(a, b))).delivered).toBe(false);
    expect(b.received).toHaveLength(1);
  });
});

describe("what the receiver refuses", () => {
  it("a message addressed to another Hub", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b);
    const elsewhere = publicKeyToDID(generateKeyPair().publicKey);
    const ack = await raw(a, b, [encodeFrame(envelopeFor(a.signer, tx(a, elsewhere)))]);
    expect(ack).toMatchObject({ status: "rejected", reason: expect.stringMatching(/not addressed/) });
    expect(b.received).toEqual([]);
  });

  it("a valid message another Hub signed, handed over by a different Hub: refused, and not counted as seen", async () => {
    const a = await makeHub(); // the real author
    const mallory = await makeHub(); // passes it on as if it were their own
    const b = await makeHub();
    await listen(b);
    const envelope = envelopeFor(a.signer, tx(a, b.did, 7));

    const stolen = await raw(mallory, b, [encodeFrame(envelope)]);
    expect(stolen).toEqual({ status: "rejected", reason: "stream peer is not the sending Hub" });
    expect(b.received).toEqual([]);

    // The author can still deliver it: the refused attempt did not use up the message.
    const honest = await raw(a, b, [encodeFrame(envelope)]);
    expect(honest).toEqual({ status: "accepted" });
    expect(b.received).toHaveLength(1);
  });

  it("a message with a bad signature, or one that is not a message at all", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b);
    const forged = JSON.parse(envelopeFor(a.signer, tx(a, b.did)));
    forged.signature = "0".repeat(forged.signature.length);
    expect((await raw(a, b, [encodeFrame(JSON.stringify(forged))]))?.status).toBe("rejected");
    expect((await raw(a, b, [encodeFrame("not json")]))?.status).toBe("rejected");
    expect((await raw(a, b, [encodeFrame("{}")]))?.status).toBe("rejected");
    expect(b.received).toEqual([]);
  });

  it("the same message twice: the receiver answers duplicate, applies it once, and the sender counts it delivered", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b);
    const transport = createLibp2pTransport(a.node, a.cfg, a.bus, { ackTimeoutMs: 2_000, connectContext: { resolve: async () => addrsOf(b) } });
    const envelope = envelopeFor(a.signer, tx(a, b.did));
    await transport(b.did, envelope);
    await expect(transport(b.did, envelope)).resolves.toBeUndefined();
    expect(b.received).toHaveLength(1);
    expect(await raw(a, b, [encodeFrame(envelope)])).toEqual({ status: "duplicate" });
    expect(b.received).toHaveLength(1);
  });

  it("re-signed copy of a delivered message (what the drain loop sends) is a duplicate, not a failure", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b);
    const message = tx(a, b.did);
    // The drain loop signs each attempt again: new nonce, new envelope, same transaction id.
    expect(await raw(a, b, [encodeFrame(envelopeFor(a.signer, message))])).toEqual({ status: "accepted" });
    expect(await raw(a, b, [encodeFrame(envelopeFor(a.signer, message))])).toEqual({ status: "duplicate" });
    expect(b.received).toHaveLength(1);
  });

  it("an answer lost after delivery: the queued retry is marked delivered, not retried until it dies", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b);
    const message = tx(a, b.did, 5);
    // First attempt reaches B, but A never hears back (as if the answer were lost): it stays queued.
    expect(await raw(a, b, [encodeFrame(envelopeFor(a.signer, message))])).toEqual({ status: "accepted" });
    const ctx = sender(a, b);
    const { enqueue } = await import("../src/messaging/outboundQueue.js");
    enqueue(a.db, b.did, message);
    expect(pendingCount(a.db)).toBe(1);

    const { drainNow } = await import("../src/messaging/dispatch.js");
    const result = await drainNow(ctx);
    expect(result).toEqual({ delivered: 1, retried: 0, dead: 0 });
    expect(pendingCount(a.db)).toBe(0);
    expect(b.received).toHaveLength(1); // applied once only
  });

  it("a duplicate only counts for the real sender: someone else's copy is still refused", async () => {
    const a = await makeHub();
    const mallory = await makeHub();
    const b = await makeHub();
    await listen(b);
    const envelope = envelopeFor(a.signer, tx(a, b.did));
    expect(await raw(a, b, [encodeFrame(envelope)])).toEqual({ status: "accepted" });
    expect(await raw(mallory, b, [encodeFrame(envelope)])).toEqual({ status: "rejected", reason: "stream peer is not the sending Hub" });
  });

  it("a forged copy of a delivered message is rejected, not called a duplicate", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b);
    const message = tx(a, b.did);
    expect(await raw(a, b, [encodeFrame(envelopeFor(a.signer, message))])).toEqual({ status: "accepted" });
    const forged = JSON.parse(envelopeFor(a.signer, message));
    forged.signature = "0".repeat(forged.signature.length);
    expect((await raw(a, b, [encodeFrame(JSON.stringify(forged))]))?.status).toBe("rejected");
    // A changed body under the same transaction id is also rejected, not waved through as a duplicate.
    const changed = JSON.parse(envelopeFor(a.signer, message));
    const body = JSON.parse(changed.payload);
    body.payload = { n: 999 };
    changed.payload = JSON.stringify(body);
    expect((await raw(a, b, [encodeFrame(JSON.stringify(changed))]))?.status).toBe("rejected");
    expect(b.received).toHaveLength(1);
  });

  it("a message too old for the replay window is rejected, not called a duplicate", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b);
    const old = tx(a, b.did);
    old.timestamp = new Date(Date.now() - 30 * 24 * 3_600_000).toISOString();
    expect(await raw(a, b, [encodeFrame(envelopeFor(a.signer, old))])).toMatchObject({ status: "rejected", reason: expect.stringMatching(/older than the replay window/) });
  });

  it("an oversized frame: the stream is dropped before the body is read, and the receiver keeps working", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b, { maxBytes: 1_000 });
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, 5_000_000, false);
    expect(await raw(a, b, [header])).toBeNull();
    await send(b.did, tx(a, b.did), sender(a, b));
    expect(b.received).toHaveLength(1);
  });

  it("a peer that connects and says nothing is cut off by the read timeout", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b, { readTimeoutMs: 200 });
    const conn = await a.node.dial(b.node.getMultiaddrs());
    const stream = await conn.newStream(SAPPS_B2B_PROTOCOL);
    stream.send(new Uint8Array([0, 0])); // half a header, then silence
    await until(() => stream.status !== "open", 3_000);
    expect(b.received).toEqual([]);
    await send(b.did, tx(a, b.did), sender(a, b));
    expect(b.received).toHaveLength(1);
  });

  it("control: the genuine sending Hub passes the same stream check by hand", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b);
    const envelope = envelopeFor(a.signer, tx(a, b.did));
    const ack = await raw(a, b, [encodeFrame(envelope)]);
    expect(ack?.status).toBe("accepted"); // positive control: the genuine peer passes the same check
  });
});

describe("the sender's side of the acknowledgement", () => {
  it("a receiver that never answers makes the send fail within the ack time, and the message is queued", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await b.node.handle(SAPPS_B2B_PROTOCOL, async () => {
      await sleep(5_000); // takes the message, never answers
    });
    const started = Date.now();
    const result = await send(b.did, tx(a, b.did), sender(a, b, 300));
    expect(result.delivered).toBe(false);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(pendingCount(a.db)).toBe(1);
  });

  it("an answer that is not an acknowledgement is a failure", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await b.node.handle(SAPPS_B2B_PROTOCOL, async (stream) => {
      await readFrame(stream, 1_000_000, AbortSignal.timeout(2_000));
      stream.send(encodeFrame(JSON.stringify({ hello: "world" })));
    });
    const transport = createLibp2pTransport(a.node, a.cfg, a.bus, { ackTimeoutMs: 1_000, connectContext: { resolve: async () => addrsOf(b) } });
    await expect(transport(b.did, envelopeFor(a.signer, tx(a, b.did)))).rejects.toThrow(B2BDeliveryError);
  });

  it("an unreachable peer: NATTraversalFailed goes out, the send fails, nothing hangs", async () => {
    const a = await makeHub();
    const ghost = publicKeyToDID(generateKeyPair().publicKey);
    const failed = vi.fn();
    a.bus.on("NATTraversalFailed", failed);
    const transport = createLibp2pTransport(a.node, a.cfg, a.bus, { connectContext: { resolve: async () => ["/ip4/127.0.0.1/tcp/1"] } });
    await expect(transport(ghost, "{}")).rejects.toThrow(/unreachable/);
    expect(failed).toHaveBeenCalledTimes(1);
  });
});

describe("frames", () => {
  it("encode then decode gives the same text, including non-ASCII", async () => {
    const a = await makeHub();
    const b = await makeHub();
    const got: string[] = [];
    await b.node.handle(SAPPS_B2B_PROTOCOL, async (stream) => {
      got.push(await readFrame(stream, 1_000_000, AbortSignal.timeout(2_000)));
      stream.send(encodeFrame("ok"));
    });
    const conn = await a.node.dial(b.node.getMultiaddrs());
    const stream = await conn.newStream(SAPPS_B2B_PROTOCOL);
    const text = "R100 per 5 seats · naïve café 🚜".repeat(200);
    stream.send(encodeFrame(text));
    expect(await readFrame(stream, 1_000_000, AbortSignal.timeout(2_000))).toBe("ok");
    expect(got).toEqual([text]);
  });

  it("a frame split across many small writes still reads whole", async () => {
    const a = await makeHub();
    const b = await makeHub();
    const got: string[] = [];
    await b.node.handle(SAPPS_B2B_PROTOCOL, async (stream) => {
      got.push(await readFrame(stream, 1_000_000, AbortSignal.timeout(2_000)));
      stream.send(encodeFrame("ok"));
    });
    const conn = await a.node.dial(b.node.getMultiaddrs());
    const stream = await conn.newStream(SAPPS_B2B_PROTOCOL);
    const frame = encodeFrame("split into pieces");
    for (const byte of frame) stream.send(Uint8Array.of(byte));
    await readFrame(stream, 1_000, AbortSignal.timeout(2_000));
    expect(got).toEqual(["split into pieces"]);
  });
});

describe("whole path with a Hub that was away", () => {
  it("queued while the peer is down, delivered over libp2p when it comes back", async () => {
    // B's address and identity stay the same across a restart.
    const probe = await makeHub();
    const listenAt = probe.node.getMultiaddrs().find((m) => m.toString().includes("127.0.0.1"))!.toString().replace(/\/p2p\/.*$/, "");
    const addr = probe.node.getMultiaddrs().find((m) => m.toString().includes("127.0.0.1"))!.toString();
    const bSigner = probe.signer;
    await stopNode(probe.node);

    const a = await makeHub({ bootstrap: [addr] }); // B is down: A starts alone
    const ctx: DispatchContext = {
      signer: a.signer, db: a.db, bus: a.bus,
      transport: createLibp2pTransport(a.node, a.cfg, a.bus, { ackTimeoutMs: 2_000, connectContext: { resolve: async () => [addr] } }),
    };
    startDrainLoop(ctx);
    const events: string[] = [];
    a.bus.on("PeerReconnected", () => events.push("reconnected"));
    a.bus.on("OutboundQueueDrained", (e) => events.push(`drained:${e.count}`));

    const bDid = probe.did;
    for (const n of [1, 2, 3]) expect((await send(bDid, tx(a, bDid, n), ctx)).delivered).toBe(false);
    expect(pendingCount(a.db)).toBe(3);

    // B returns on the same address with the same key.
    const bBus = createEventBus();
    const bReceived: Array<{ n: number }> = [];
    bBus.on("B2BMessageReceived", (e) => bReceived.push(e.payload as { n: number }));
    const bNode = await createNode(config({ listenAddrs: [listenAt] }), { identity: bSigner });
    running.push(bNode);
    await startNode(bNode, bBus);
    stops.push(await registerB2BHandler(bNode, { bus: bBus, hubDid: bDid, replayGuard: new MemoryReplayGuard() }));

    await until(() => pendingCount(a.db) === 0, 10_000);
    expect(bReceived.map((p) => p.n)).toEqual([1, 2, 3]);
    expect(events).toEqual(["reconnected", "drained:3"]);
  });
});

describe("a listener that throws", () => {
  it("is answered 'rejected', not 'accepted', and the retry is applied once the listener works", async () => {
    const a = await makeHub();
    const b = await makeHub();
    await listen(b);
    let broken = true;
    const applied: string[] = [];
    b.bus.on("B2BMessageReceived", (e) => {
      if (broken) throw new Error("erp down");
      applied.push(e.transactionId);
    });
    const message = tx(a, b.did, 7);
    const frame = encodeFrame(envelopeFor(a.signer, message));

    const first = await raw(a, b, [frame]);
    expect(first?.status).toBe("rejected");
    expect(applied).toHaveLength(0);

    broken = false;
    const second = await raw(a, b, [frame]);
    expect(second?.status).toBe("accepted");
    expect(applied).toEqual([message.transactionId]);
    expect(b.replayGuard.size()).toBe(1);
  });
});

describe("readFrame with a slow drip", () => {
  it("reads a 512 KiB frame sent one byte at a time in bounded time", async () => {
    const text = "x".repeat(512 * 1024);
    const frame = encodeFrame(text);
    const fake = {
      abort: () => {},
      async *[Symbol.asyncIterator]() {
        for (let i = 0; i < frame.length; i++) yield frame.subarray(i, i + 1);
      },
    };
    const start = Date.now();
    const got = await readFrame(fake as never, 1024 * 1024, AbortSignal.timeout(20_000));
    expect(got.length).toBe(text.length);
    expect(Date.now() - start).toBeLessThan(5_000);
  });

  it("still refuses an oversize declared length before reading the body", async () => {
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, 2_000_000, false);
    const fake = { abort: () => {}, async *[Symbol.asyncIterator]() { for (const b of header) yield Uint8Array.of(b); } };
    await expect(readFrame(fake as never, 1024 * 1024, AbortSignal.timeout(2_000))).rejects.toThrow(/over the/);
  });
});
