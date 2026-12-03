// TASK-P2P-010: libp2p node lifecycle, config, and two nodes connecting in-process.
import { describe, it, expect, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createEventBus } from "../src/messaging/bus.js";
import { parseP2PConfig, InvalidP2PConfig, type P2PCoreConfig } from "../src/config.js";
import { createNode, startNode, stopNode, libp2pKeyFromSigner, type HubNode } from "../src/network/node.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID, didToPublicKey } from "../src/identity/did.js";
import { multiaddr } from "@multiformats/multiaddr";
import { peerIdFromPrivateKey } from "@libp2p/peer-id";

const config = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"],
  bootstrapPeers: [],
  iceServers: [],
  seednodeEndpoints: [],
  dhtMode: "server",
  natTimeouts: { stunMs: 3_000, turnMs: 5_000, seednodeMs: 10_000 },
  bootstrapTimeoutMs: 400,
  reconnectIntervalMs: 200,
  dhtQueryTimeoutMs: 3_000,
  peerCacheTTLHours: 72,
  outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

const running: HubNode[] = [];
async function boot(over: Partial<P2PCoreConfig> = {}, identity?: ReturnType<typeof keyPairSigner>) {
  const bus = createEventBus();
  const node = await createNode(config(over), identity ? { identity } : {});
  running.push(node);
  await startNode(node, bus);
  return { node, bus };
}
afterEach(async () => {
  await Promise.all(running.splice(0).map((n) => stopNode(n)));
});

const until = async (check: () => boolean | Promise<boolean>, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe("P2PCoreConfig", () => {
  it("accepts a complete config", () => {
    expect(parseP2PConfig(config())).toEqual(config());
  });

  it("has no defaults: every missing field is an error", () => {
    for (const key of Object.keys(config())) {
      const { [key as keyof P2PCoreConfig]: _removed, ...rest } = config();
      expect(() => parseP2PConfig(rest), key).toThrow(InvalidP2PConfig);
    }
  });

  it("rejects unknown fields, bad modes and impossible retry settings", () => {
    expect(() => parseP2PConfig({ ...config(), extra: 1 })).toThrow(InvalidP2PConfig);
    expect(() => parseP2PConfig({ ...config(), dhtMode: "auto" })).toThrow(InvalidP2PConfig);
    expect(() => parseP2PConfig({ ...config(), peerCacheTTLHours: 0 })).toThrow(InvalidP2PConfig);
    expect(() => parseP2PConfig({ ...config(), outboundRetry: { initialDelayMs: 10, maxDelayMs: 5, maxAttempts: 1 } })).toThrow(/maxDelayMs/);
  });

  it("createNode checks the config before it builds anything", async () => {
    await expect(createNode({ ...config(), dhtMode: "nope" } as unknown as P2PCoreConfig)).rejects.toThrow(InvalidP2PConfig);
  });

  it("the node source holds no peer address, STUN or TURN server", () => {
    const src = readFileSync(new URL("../src/network/node.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/stun:|turn:|\/dns[46]?\/|\/ip[46]\/\d/);
  });
});

describe("node lifecycle", () => {
  it("startNode listens and emits NodeReady once (island, because there is nobody to reach)", async () => {
    const bus = createEventBus();
    const ready = vi.fn();
    bus.on("NodeReady", ready);
    const node = await createNode(config());
    running.push(node);
    expect(node.status).toBe("stopped");

    await startNode(node, bus);
    expect(node.status).toBe("started");
    expect(node.getMultiaddrs().length).toBeGreaterThan(0);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith({ mode: "island" });

    await startNode(node, bus); // second call changes nothing
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("stopNode closes every connection and can be called twice", async () => {
    const a = await boot();
    const b = await boot();
    await b.node.dial(a.node.getMultiaddrs());
    await until(() => a.node.getConnections().length === 1);

    await stopNode(b.node);
    expect(b.node.status).toBe("stopped");
    expect(b.node.getConnections()).toEqual([]);
    await until(() => a.node.getConnections().length === 0);
    await expect(stopNode(b.node)).resolves.toBeUndefined();
  });

  it("the DHT mode comes from config", async () => {
    const server = await boot({ dhtMode: "server" });
    const client = await boot({ dhtMode: "client" });
    expect((server.node.services as any).dht.getMode()).toBe("server");
    expect((client.node.services as any).dht.getMode()).toBe("client");
  });
});

describe("two nodes in one process", () => {
  it("connect over TCP with Noise and Yamux, and both see the connection", async () => {
    const a = await boot();
    const b = await boot();
    const conn = await b.node.dial(a.node.getMultiaddrs());

    expect(conn.remotePeer.equals(a.node.peerId)).toBe(true);
    await until(() => a.node.getConnections(b.node.peerId).length === 1);
    expect(b.node.getConnections(a.node.peerId)).toHaveLength(1);
  });

  it("identify tells each node what the other speaks", async () => {
    const a = await boot();
    const b = await boot();
    await b.node.dial(a.node.getMultiaddrs());
    await until(() => b.node.getConnections(a.node.peerId).length > 0);
    await until(async () => {
      const known = await b.node.peerStore.get(a.node.peerId).catch(() => undefined);
      return known !== undefined && known.protocols.length > 0;
    });
    const peer = await b.node.peerStore.get(a.node.peerId);
    expect(peer.protocols.some((p) => p.includes("kad"))).toBe(true);
  });

  it("a node finds its bootstrap peer from the config list alone", async () => {
    const a = await boot();
    const list = a.node.getMultiaddrs().map((m) => m.toString());
    const b = await boot({ bootstrapPeers: list });
    await until(() => b.node.getConnections(a.node.peerId).length > 0);
    expect(b.node.getConnections(a.node.peerId).length).toBeGreaterThan(0);
  });
});

describe("hub identity", () => {
  it("the PeerId comes from the hub's did:key public key", async () => {
    const signer = keyPairSigner(generateKeyPair());
    const node = await createNode(config(), { identity: signer });
    running.push(node);
    expect(Buffer.from(node.peerId.publicKey!.raw)).toEqual(Buffer.from(signer.publicKey));
    expect(didToPublicKey(publicKeyToDID(signer.publicKey))).toEqual(signer.publicKey);
  });

  it("the private key cannot be read back from the libp2p key", () => {
    const signer = keyPairSigner(generateKeyPair());
    const key = libp2pKeyFromSigner(signer);
    expect(() => key.raw).toThrow(/keystore/);
    expect(JSON.stringify(Object.keys(key))).not.toMatch(/private/i);
    expect(peerIdFromPrivateKey(key).publicKey!.raw).toEqual(signer.publicKey);
  });

  it("two nodes with signer identities connect: every handshake signature comes from the signer", async () => {
    const sa = keyPairSigner(generateKeyPair());
    const sb = keyPairSigner(generateKeyPair());
    const spyA = vi.spyOn(sa, "sign");
    const spyB = vi.spyOn(sb, "sign");
    const a = await boot({}, sa);
    const b = await boot({}, sb);
    await b.node.dial(a.node.getMultiaddrs());
    await until(() => a.node.getConnections(b.node.peerId).length === 1);
    expect(spyA).toHaveBeenCalled();
    expect(spyB).toHaveBeenCalled();
  });

  it("a dial to a peer id that does not match the key it answers with is refused", async () => {
    const a = await boot();
    const c = await boot();
    const wrong = a.node.getMultiaddrs()[0]!.toString().replace(a.node.peerId.toString(), c.node.peerId.toString());
    const b = await boot();
    await expect(b.node.dial(multiaddr(wrong))).rejects.toThrow();
    expect(b.node.getConnections()).toEqual([]);
  });
});
