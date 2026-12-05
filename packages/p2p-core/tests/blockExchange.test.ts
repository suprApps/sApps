// TASK-P2P-021: block exchange between Hubs over real libp2p streams, through the block policy only.
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { multiaddr } from "@multiformats/multiaddr";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import * as dagJson from "multiformats/codecs/json";
import { sha256 } from "multiformats/hashes/sha2";
import { createEventBus } from "../src/messaging/bus.js";
import type { P2PCoreConfig } from "../src/config.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { readFrame, writeFrame } from "../src/network/b2bTransport.js";
import { fetchBlock, registerBlockHandler, BlockUnavailable, SAPPS_BLOCK_PROTOCOL, MAX_BLOCK_BYTES } from "../src/network/blockExchange.js";
import { initHelia, closeHelia } from "../src/storage/helia.js";
import { initBlockClasses, putClassifiedBlock, type ClassifiedStore } from "../src/storage/blockPolicy.js";
import { createP2PCore } from "../src/core.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID, type Signer } from "../src/identity/did.js";

const config = (): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c().catch(() => {});
});

async function hub(opts: { store?: boolean } = {}) {
  const signer: Signer = keyPairSigner(generateKeyPair());
  const node: HubNode = await createNode(config(), { identity: signer });
  cleanup.push(() => stopNode(node));
  await startNode(node, createEventBus());
  let store: ClassifiedStore | null = null;
  if (opts.store) {
    const dir = mkdtempSync(join(tmpdir(), "sapps-blocks-"));
    const db = new Database(":memory:");
    initBlockClasses(db);
    store = { helia: await initHelia("node", dir), db };
    const s = store;
    cleanup.push(async () => { await closeHelia(s.helia); rmSync(dir, { recursive: true, force: true }); });
    const stop = await registerBlockHandler(node, store);
    cleanup.push(stop);
  }
  return { signer, did: publicKeyToDID(signer.publicKey), node, store, source: () => ({ did: publicKeyToDID(signer.publicKey), addrs: node.getMultiaddrs().map((a) => a.toString()) }) };
}

const signal = () => AbortSignal.timeout(10_000);
const text = (s: string) => new TextEncoder().encode(s);

describe("block exchange", () => {
  it("a PUBLIC block goes to any Hub, and the bytes match the CID", async () => {
    const owner = await hub({ store: true });
    const other = await hub();
    const cid = await putClassifiedBlock(owner.store!, text("public price list"), { class: "PUBLIC" });
    expect(new TextDecoder().decode(await fetchBlock(other.node, owner.source(), cid, signal()))).toBe("public price list");
  });

  it("a SHARED_B2B block goes only to the Hubs on its list", async () => {
    const owner = await hub({ store: true });
    const partner = await hub();
    const stranger = await hub();
    const cid = await putClassifiedBlock(owner.store!, text("our shared PO"), { class: "SHARED_B2B", allowedPeers: [partner.did] });
    expect(new TextDecoder().decode(await fetchBlock(partner.node, owner.source(), cid, signal()))).toBe("our shared PO");
    await expect(fetchBlock(stranger.node, owner.source(), cid, signal())).rejects.toThrow(/does not give this block/);
  });

  it("a PRIVATE block goes to no other Hub, even one on no list; same answer as a missing block", async () => {
    const owner = await hub({ store: true });
    const other = await hub();
    const privateCid = await putClassifiedBlock(owner.store!, text("ledger row"));
    const missing = CID.createV1(raw.code, await sha256.digest(text("never stored")));
    const a = await fetchBlock(other.node, owner.source(), privateCid, signal()).catch((e: Error) => e.message);
    const b = await fetchBlock(other.node, owner.source(), missing, signal()).catch((e: Error) => e.message);
    expect(a).toBe(b);
    expect(a).toMatch(/BlockUnavailable/);
  });

  it("a DID written in the request is ignored: the asker is the peer the handshake proved", async () => {
    const owner = await hub({ store: true });
    const partner = await hub();
    const stranger = await hub();
    const cid = await putClassifiedBlock(owner.store!, text("for partner only"), { class: "SHARED_B2B", allowedPeers: [partner.did] });
    const conn = await stranger.node.dial(multiaddr(owner.source().addrs[0]!));
    const stream = await conn.newStream(SAPPS_BLOCK_PROTOCOL);
    await writeFrame(stream, JSON.stringify({ type: "BlockRequest", cid: cid.toString(), did: partner.did }));
    expect(JSON.parse(await readFrame(stream, 4096, signal()))).toEqual({ type: "BlockReply", status: "unavailable" });
    await stream.close();
  });

  it("a bad request, or a CID of another kind, gets the same unavailable answer", async () => {
    const owner = await hub({ store: true });
    const other = await hub();
    const ask = async (frame: string) => {
      const stream = await (await other.node.dial(multiaddr(owner.source().addrs[0]!))).newStream(SAPPS_BLOCK_PROTOCOL);
      await writeFrame(stream, frame);
      const reply = JSON.parse(await readFrame(stream, 4096, signal()));
      await stream.close();
      return reply;
    };
    const dagCid = CID.createV1(dagJson.code, await sha256.digest(text("{}")));
    for (const frame of ["not json", JSON.stringify({ type: "Other" }), JSON.stringify({ type: "BlockRequest", cid: "nope" }), JSON.stringify({ type: "BlockRequest", cid: dagCid.toString() })]) {
      expect(await ask(frame)).toEqual({ type: "BlockReply", status: "unavailable" });
    }
  });

  it("the client refuses bytes that do not match the CID, and a peer that is not the Hub asked for", async () => {
    const liar = await hub();
    const other = await hub();
    const cid = CID.createV1(raw.code, await sha256.digest(text("the real bytes")));
    await liar.node.handle(SAPPS_BLOCK_PROTOCOL, async (stream) => {
      await readFrame(stream, 4096, signal());
      await writeFrame(stream, JSON.stringify({ type: "BlockReply", status: "ok", data: Buffer.from("other bytes").toString("base64") }));
      await stream.close();
    });
    await expect(fetchBlock(other.node, liar.source(), cid, signal())).rejects.toThrow(/do not match the CID/);
    const impostor = { did: publicKeyToDID(generateKeyPair().publicKey), addrs: liar.source().addrs };
    await expect(fetchBlock(other.node, impostor, cid, signal())).rejects.toThrow(/not the Hub asked for/);
  });

  it("a block over the size limit is not sent", async () => {
    const owner = await hub({ store: true });
    const other = await hub();
    const cid = await putClassifiedBlock(owner.store!, new Uint8Array(MAX_BLOCK_BYTES + 1), { class: "PUBLIC" });
    await expect(fetchBlock(other.node, owner.source(), cid, signal())).rejects.toThrow(BlockUnavailable);
  });
});

describe("createP2PCore with storage and a network", () => {
  it("serves its blocks to other Hubs and fetches theirs, through the policy", async () => {
    const make = async () => {
      const signer = keyPairSigner(generateKeyPair());
      const dir = mkdtempSync(join(tmpdir(), "sapps-core-blocks-"));
      const core = await createP2PCore({ signer, db: new Database(":memory:"), network: config(), storage: { env: "node", basePath: dir } });
      cleanup.push(async () => { await core.stop(); rmSync(dir, { recursive: true, force: true }); });
      await core.start();
      return core;
    };
    const a = await make();
    const b = await make();
    const shared = await putClassifiedBlock(a.blocks!.store, text("for b"), { class: "SHARED_B2B", allowedPeers: [b.did] });
    const secret = await putClassifiedBlock(a.blocks!.store, text("a only"));
    const source = { did: a.did, addrs: a.node!.getMultiaddrs().map((x) => x.toString()) };
    expect(new TextDecoder().decode(await b.blocks!.fetch(source, shared, signal()))).toBe("for b");
    await expect(b.blocks!.fetch(source, secret, signal())).rejects.toThrow(BlockUnavailable);
  });
});
