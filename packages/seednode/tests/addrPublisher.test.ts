// The publisher: nothing without a public address, a rising sequence number, one failure report per dead directory peer, stop().
import { afterEach, describe, expect, it } from "vitest";
import {
  createAddrDirectory, createEventBus, createNode, generateKeyPair, keyPairSigner, publicKeyToDID, registerAddrDirectory, startNode, stopNode, type HubNode, type P2PCoreConfig, type Signer,
} from "@sapps/p2p-core";
import { startAddrPublisher } from "../src/addrPublisher.js";

const network = (): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0/ws"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});
const nodes: HubNode[] = [];
const stops: Array<() => void> = [];
afterEach(async () => {
  stops.splice(0).forEach((s) => s());
  await Promise.all(nodes.splice(0).map((n) => stopNode(n).catch(() => {})));
});
const start = async (identity?: Signer): Promise<HubNode> => {
  const n = await createNode(network(), identity ? { identity } : {});
  await startNode(n, createEventBus());
  nodes.push(n);
  return n;
};
const wsAddr = (n: HubNode): string => n.getMultiaddrs().map((a) => a.toString()).find((a) => a.includes("/ws/p2p/"))!;

describe("address publisher", () => {
  it("publishes nothing without an address, then a newer record each time, into its own store and the directory", async () => {
    const dirNode = await start();
    const dir = await registerAddrDirectory(dirNode, { allowLocalAddrs: true });
    const signer = keyPairSigner(generateKeyPair());
    const node = await start(signer);
    const own = createAddrDirectory({ maxRecords: 5 });
    let addrs: string[] = [];
    const errors: unknown[] = [];
    const pub = startAddrPublisher({ node, signer, directory: own, peers: [wsAddr(dirNode), wsAddr(node)], addrs: () => addrs, allowLocalAddrs: true, onError: (e) => errors.push(e) });
    stops.push(pub.stop);
    await pub.publishNow();
    expect(own.size).toBe(0);
    addrs = [wsAddr(node)];
    await Promise.all([pub.publishNow(), pub.publishNow()]); // the second call is folded into a rerun
    const first = own.get(publicKeyToDID(signer.publicKey))!;
    expect(first.addrs).toEqual(addrs);
    expect(dir.directory.get(first.did)?.seq).toBe(first.seq);
    await pub.publishNow();
    expect(own.get(first.did)!.seq).toBeGreaterThan(first.seq);
    expect(errors).toEqual([]);
  });

  it("never publishes to itself: a directory entry with its own peer id is skipped (the owner's Seednode is in the default list)", async () => {
    const signer = keyPairSigner(generateKeyPair());
    const node = await start(signer);
    const id = node.peerId.toString();
    const own = createAddrDirectory({ maxRecords: 5 });
    const errors: unknown[] = [];
    const self = [`/dns4/seed.example.com/tcp/443/tls/ws/p2p/${id}`, wsAddr(node)];
    const pub = startAddrPublisher({ node, signer, directory: own, peers: self, addrs: () => [wsAddr(node)], allowLocalAddrs: true, onError: (e) => errors.push(e) });
    stops.push(pub.stop);
    await pub.publishNow();
    expect(own.size).toBe(1); // its own store has the record
    expect(errors).toEqual([]); // and nothing was dialled, so nothing failed
  });

  it("signs only public addresses unless local ones are allowed", async () => {
    const signer = keyPairSigner(generateKeyPair());
    const node = await start(signer);
    const own = createAddrDirectory({ maxRecords: 5 });
    const pub = startAddrPublisher({ node, signer, directory: own, peers: [], addrs: () => [wsAddr(node)] });
    stops.push(pub.stop);
    await pub.publishNow();
    expect(own.size).toBe(0);
  });

  it("reports a directory peer that did not store the record, and does nothing after stop()", async () => {
    const dirNode = await start();
    const deadAddr = wsAddr(dirNode);
    await stopNode(dirNode);
    const signer = keyPairSigner(generateKeyPair());
    const node = await start(signer);
    const errors: Error[] = [];
    const pub = startAddrPublisher({ node, signer, directory: createAddrDirectory({ maxRecords: 5 }), peers: [deadAddr], addrs: () => [wsAddr(node)], allowLocalAddrs: true, onError: (e) => errors.push(e as Error) });
    await pub.publishNow();
    expect(errors[0]?.message).toContain("not stored by 1 of 1 directory peers");
    pub.stop();
    await pub.publishNow();
    expect(errors).toHaveLength(1);
  });
});
