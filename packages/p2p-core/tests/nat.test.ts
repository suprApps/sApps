// TASK-P2P-012: NAT traversal fallback chain (direct/STUN -> TURN -> Seednode relay).
import { describe, it, expect, vi, afterEach } from "vitest";
import type { Connection } from "@libp2p/interface";
import { createEventBus } from "../src/messaging/bus.js";
import type { P2PCoreConfig } from "../src/config.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import {
  connect, defaultDialers, peerIdFromDid, turnServers, SAPPS_B2B_PROTOCOL, type NatDialers, type NatStage,
} from "../src/network/nat.js";
import { peerIdFromString } from "@libp2p/peer-id";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "../src/identity/did.js";

const config = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"],
  bootstrapPeers: [],
  iceServers: [
    { urls: "stun:stun.example.test:3478" },
    { urls: ["turn:turn.example.test:3478"], username: "user-secret-name", credential: "turn-secret-credential" },
  ],
  seednodeEndpoints: ["/dns4/seed.example.test/tcp/443/wss/p2p/12D3KooWSeedPlaceholder"],
  dhtMode: "server",
  natTimeouts: { stunMs: 60, turnMs: 80, seednodeMs: 100 },
  bootstrapTimeoutMs: 400,
  reconnectIntervalMs: 200,
  dhtQueryTimeoutMs: 1_000,
  peerCacheTTLHours: 72,
  outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

const peerSigner = keyPairSigner(generateKeyPair());
const PEER_DID = publicKeyToDID(peerSigner.publicKey);

const fakeStream = { id: "fake-stream" } as never;
const fakeConnection = (opened: string[] = []) =>
  ({ remotePeer: peerIdFromString(peerIdFromDid(PEER_DID)), close: vi.fn(async () => {}), newStream: vi.fn(async (protocol: string) => { opened.push(protocol); return fakeStream; }) }) as unknown as Connection;

type Plan = Partial<Record<NatStage, "ok" | "fail" | "hang">>;
function dialers(plan: Plan) {
  const calls: NatStage[] = [];
  const signals: Partial<Record<NatStage, AbortSignal>> = {};
  const at: Partial<Record<NatStage, number>> = {};
  const started = Date.now();
  const make = (stage: NatStage) => (_t: unknown, signal: AbortSignal) => {
    calls.push(stage);
    signals[stage] = signal;
    at[stage] = Date.now() - started;
    const how = plan[stage] ?? "fail";
    if (how === "ok") return Promise.resolve(fakeConnection());
    if (how === "fail") return Promise.reject(new Error(`${stage} refused`));
    return new Promise<Connection>(() => {}); // ignores the abort signal on purpose
  };
  const d: NatDialers = { stun: make("stun"), turn: make("turn"), seednode: make("seednode") };
  return { d, calls, signals, at };
}

const noNode = {} as HubNode;
const noEndpoints = async () => ["/ip4/203.0.113.9/tcp/4001"];

describe("fallback order", () => {
  it("direct works: TURN and the Seednode are never tried", async () => {
    const bus = createEventBus();
    const failed = vi.fn();
    bus.on("NATTraversalFailed", failed);
    const x = dialers({ stun: "ok" });
    const r = await connect(noNode, PEER_DID, config(), { bus, dialers: x.d, resolve: noEndpoints });
    expect(r).toEqual({ stream: fakeStream, via: "stun" });
    expect(x.calls).toEqual(["stun"]);
    expect(failed).not.toHaveBeenCalled();
  });

  it("STUN fails: TURN is tried next, and the Seednode is not", async () => {
    const x = dialers({ stun: "fail", turn: "ok" });
    const r = await connect(noNode, PEER_DID, config(), { bus: createEventBus(), dialers: x.d, resolve: noEndpoints });
    expect(r?.via).toBe("turn");
    expect(x.calls).toEqual(["stun", "turn"]);
  });

  it("STUN and TURN fail: the Seednode relay is tried and wins", async () => {
    const x = dialers({ stun: "fail", turn: "fail", seednode: "ok" });
    const r = await connect(noNode, PEER_DID, config(), { bus: createEventBus(), dialers: x.d, resolve: noEndpoints });
    expect(r?.via).toBe("seednode");
    expect(x.calls).toEqual(["stun", "turn", "seednode"]);
  });

  it("all three fail: returns null and emits NATTraversalFailed once, naming every step", async () => {
    const bus = createEventBus();
    const failed = vi.fn();
    bus.on("NATTraversalFailed", failed);
    const x = dialers({});
    const r = await connect(noNode, PEER_DID, config(), { bus, dialers: x.d, resolve: noEndpoints });
    expect(r).toBeNull();
    expect(x.calls).toEqual(["stun", "turn", "seednode"]);
    expect(failed).toHaveBeenCalledTimes(1);
    const evt = failed.mock.calls[0]![0] as { toHub: string; reason: string };
    expect(evt.toHub).toBe(PEER_DID);
    expect(evt.reason).toMatch(/stun: stun refused; turn: turn refused; seednode: seednode refused/);
  });

  it("a failure never leaks ICE credentials into the event", async () => {
    const bus = createEventBus();
    const failed = vi.fn();
    bus.on("NATTraversalFailed", failed);
    await connect(noNode, PEER_DID, config(), { bus, dialers: dialers({}).d, resolve: noEndpoints });
    expect(JSON.stringify(failed.mock.calls)).not.toMatch(/user-secret-name|turn-secret-credential/);
  });
});

describe("time limits", () => {
  it("a step that hangs and ignores its abort signal is cut off at its limit, then the next step runs", async () => {
    const x = dialers({ stun: "hang", turn: "ok" });
    const r = await connect(noNode, PEER_DID, config(), { bus: createEventBus(), dialers: x.d, resolve: noEndpoints });
    expect(r?.via).toBe("turn");
    expect(x.at.turn!).toBeGreaterThanOrEqual(55); // waited out the 60 ms STUN window
    expect(x.at.turn!).toBeLessThan(400);
  });

  it("each step's signal is aborted when its time is up", async () => {
    const x = dialers({ stun: "hang", turn: "hang", seednode: "hang" });
    const r = await connect(noNode, PEER_DID, config(), { bus: createEventBus(), dialers: x.d, resolve: noEndpoints });
    expect(r).toBeNull();
    for (const s of ["stun", "turn", "seednode"] as const) expect(x.signals[s]!.aborted, s).toBe(true);
  });

  it("limits come from config: a longer TURN window lets a slower step finish", async () => {
    const slowTurn: NatDialers = {
      stun: () => Promise.reject(new Error("no")),
      turn: () => new Promise((res) => setTimeout(() => res(fakeConnection()), 120)),
      seednode: () => Promise.reject(new Error("no")),
    };
    const cfg = (turnMs: number) => config({ natTimeouts: { stunMs: 30, turnMs, seednodeMs: 30 } });
    expect((await connect(noNode, PEER_DID, cfg(50), { bus: createEventBus(), dialers: slowTurn, resolve: noEndpoints }))).toBeNull();
    expect((await connect(noNode, PEER_DID, cfg(500), { bus: createEventBus(), dialers: slowTurn, resolve: noEndpoints }))?.via).toBe("turn");
  });

  it("total time with every step hanging is the sum of the three limits, not more", async () => {
    const started = Date.now();
    await connect(noNode, PEER_DID, config(), { bus: createEventBus(), dialers: dialers({ stun: "hang", turn: "hang", seednode: "hang" }).d, resolve: noEndpoints });
    expect(Date.now() - started).toBeLessThan(60 + 80 + 100 + 400);
  });
});

describe("what connect does around the steps", () => {
  it("hands the dialers the peer id from the DID and the endpoints the resolver found", async () => {
    const seen: unknown[] = [];
    const d: NatDialers = { stun: async (t) => { seen.push(t); return fakeConnection(); }, turn: async () => fakeConnection(), seednode: async () => fakeConnection() };
    await connect(noNode, PEER_DID, config(), { bus: createEventBus(), dialers: d, resolve: noEndpoints });
    expect(seen).toEqual([{ peerId: peerIdFromDid(PEER_DID), endpoints: ["/ip4/203.0.113.9/tcp/4001"] }]);
  });

  it("opens the B2B protocol by default, or the one asked for", async () => {
    const opened: string[] = [];
    const d: NatDialers = { stun: async () => fakeConnection(opened), turn: async () => fakeConnection(), seednode: async () => fakeConnection() };
    await connect(noNode, PEER_DID, config(), { bus: createEventBus(), dialers: d, resolve: noEndpoints });
    await connect(noNode, PEER_DID, config(), { bus: createEventBus(), dialers: d, resolve: noEndpoints, protocol: "/x/1" });
    expect(opened).toEqual([SAPPS_B2B_PROTOCOL, "/x/1"]);
  });

  it("a connection whose stream cannot be opened counts as a failed step", async () => {
    const bad = { newStream: async () => { throw new Error("protocol not supported"); } } as unknown as Connection;
    const d: NatDialers = { stun: async () => bad, turn: async () => fakeConnection(), seednode: async () => fakeConnection() };
    const r = await connect(noNode, PEER_DID, config(), { bus: createEventBus(), dialers: d, resolve: noEndpoints });
    expect(r?.via).toBe("turn");
  });

  it("a resolver that throws does not stop the relay: it needs only the peer id", async () => {
    const x = dialers({ stun: "fail", turn: "fail", seednode: "ok" });
    const r = await connect(noNode, PEER_DID, config(), {
      bus: createEventBus(), dialers: x.d, resolve: async () => { throw new Error("dht down"); },
    });
    expect(r?.via).toBe("seednode");
  });

  it("an invalid DID gives null and a failure event, and tries nothing", async () => {
    const bus = createEventBus();
    const failed = vi.fn();
    bus.on("NATTraversalFailed", failed);
    const x = dialers({ stun: "ok" });
    for (const bad of ["", "not-a-did", "did:web:example.com", "did:key:zNope"]) {
      expect(await connect(noNode, bad, config(), { bus, dialers: x.d, resolve: noEndpoints }), bad).toBeNull();
    }
    expect(x.calls).toEqual([]);
    expect(failed).toHaveBeenCalledTimes(4);
  });

  it("after total failure the bus and the other listeners still work", async () => {
    const bus = createEventBus();
    const later = vi.fn();
    bus.on("NATTraversalFailed", () => { throw new Error("a listener blew up"); });
    bus.on("NATTraversalFailed", later);
    const errors = vi.fn();
    bus.on("BusError", errors);
    expect(await connect(noNode, PEER_DID, config(), { bus, dialers: dialers({}).d, resolve: noEndpoints })).toBeNull();
    expect(later).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledTimes(1);
    const ready = vi.fn();
    bus.on("NodeReady", ready);
    bus.emit("NodeReady", { mode: "island" });
    expect(ready).toHaveBeenCalledTimes(1);
  });
});

describe("default dialers", () => {
  const target = { peerId: peerIdFromDid(PEER_DID), endpoints: ["/ip4/203.0.113.9/tcp/4001", "/ip4/203.0.113.9/udp/4002/webrtc-direct/certhash/uEiAAAA"] };
  const spyNode = () => {
    const dialed: string[] = [];
    const node = { dial: vi.fn(async (a: { toString(): string }) => { dialed.push(a.toString()); return fakeConnection(); }) } as unknown as HubNode;
    return { node, dialed };
  };

  it("STUN step dials the announced endpoints with the peer id added", async () => {
    const { node, dialed } = spyNode();
    await defaultDialers(node, config()).stun(target, new AbortController().signal);
    expect(dialed).toEqual(target.endpoints.map((e) => `${e}/p2p/${target.peerId}`));
  });

  it("STUN step with no endpoints rejects instead of dialing nothing", async () => {
    await expect(defaultDialers(spyNode().node, config()).stun({ ...target, endpoints: [] }, new AbortController().signal)).rejects.toThrow(/no address/);
  });

  it("TURN step is skipped when no TURN server is configured, and needs a WebRTC endpoint", async () => {
    const noTurn = config({ iceServers: [{ urls: "stun:stun.example.test:3478" }] });
    expect(turnServers(noTurn)).toEqual([]);
    await expect(defaultDialers(spyNode().node, noTurn).turn(target, new AbortController().signal)).rejects.toThrow(/no TURN/);
    await expect(defaultDialers(spyNode().node, config()).turn({ ...target, endpoints: ["/ip4/1.1.1.1/tcp/1"] }, new AbortController().signal)).rejects.toThrow(/WebRTC/);
    const { node, dialed } = spyNode();
    await defaultDialers(node, config()).turn(target, new AbortController().signal);
    expect(dialed).toEqual([`${target.endpoints[1]}/p2p/${target.peerId}`]);
  });

  it("Seednode step dials through the relay address of each configured Seednode", async () => {
    const { node, dialed } = spyNode();
    const cfg = config({ seednodeEndpoints: ["/dns4/a.example.test/tcp/443/wss/p2p/12D3KooWAAA", "/dns4/b.example.test/tcp/443/wss/p2p/12D3KooWBBB/p2p-circuit"] });
    await defaultDialers(node, cfg).seednode(target, new AbortController().signal);
    expect(dialed).toEqual([
      `/dns4/a.example.test/tcp/443/wss/p2p/12D3KooWAAA/p2p-circuit/p2p/${target.peerId}`,
      `/dns4/b.example.test/tcp/443/wss/p2p/12D3KooWBBB/p2p-circuit/p2p/${target.peerId}`,
    ]);
    await expect(defaultDialers(node, config({ seednodeEndpoints: [] })).seednode(target, new AbortController().signal)).rejects.toThrow(/no Seednode/);
  });

  it("turnServers finds turn: and turns: urls, in strings or lists", () => {
    expect(turnServers(config({ iceServers: [{ urls: "turns:t.example.test:443" }, { urls: ["stun:s", "TURN:u"] }, { urls: "stun:only" }] }))).toHaveLength(2);
  });
});

describe("two real nodes", () => {
  const running: HubNode[] = [];
  afterEach(async () => { await Promise.all(running.splice(0).map((n) => stopNode(n))); });

  it("the peer id comes from the DID, and connect opens a working stream over a direct dial", async () => {
    const bus = createEventBus();
    const signerB = keyPairSigner(generateKeyPair());
    const didB = publicKeyToDID(signerB.publicKey);
    const a = await createNode(config());
    const b = await createNode(config(), { identity: signerB });
    running.push(a, b);
    await startNode(a, bus);
    await startNode(b, bus);
    expect(peerIdFromDid(didB)).toBe(b.peerId.toString());

    await b.handle(SAPPS_B2B_PROTOCOL, async (stream) => {
      const reader = stream[Symbol.asyncIterator]();
      const first = await reader.next();
      stream.send(new Uint8Array([...(first.value!.subarray() as Uint8Array)].reverse()));
      await stream.close();
    });

    const failed = vi.fn();
    bus.on("NATTraversalFailed", failed);
    const cfg = config({ natTimeouts: { stunMs: 3_000, turnMs: 3_000, seednodeMs: 3_000 } });
    const r = await connect(a, didB, cfg, { bus, resolve: async () => b.getMultiaddrs().map(String) });
    expect(r?.via).toBe("stun");
    expect(failed).not.toHaveBeenCalled();

    r!.stream.send(new Uint8Array([1, 2, 3]));
    const got: number[] = [];
    for await (const chunk of r!.stream) got.push(...chunk.subarray());
    expect(got).toEqual([3, 2, 1]);
  });

  it("a peer that is not there: every step fails, null comes back, and the node keeps running", async () => {
    const bus = createEventBus();
    const failed = vi.fn();
    bus.on("NATTraversalFailed", failed);
    const a = await createNode(config());
    running.push(a);
    await startNode(a, bus);
    const ghost = publicKeyToDID(keyPairSigner(generateKeyPair()).publicKey);
    const r = await connect(a, ghost, config({ natTimeouts: { stunMs: 300, turnMs: 300, seednodeMs: 300 } }), {
      bus, resolve: async () => ["/ip4/127.0.0.1/tcp/1"],
    });
    expect(r).toBeNull();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(a.status).toBe("started");
  });
});
