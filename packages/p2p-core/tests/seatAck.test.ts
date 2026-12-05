// Seat-ACK between a Hub and a Seednode over real libp2p streams, and the checks on both ends.
import { describe, it, expect, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createEventBus } from "../src/messaging/bus.js";
import type { P2PCoreConfig } from "../src/config.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { readFrame, writeFrame } from "../src/network/b2bTransport.js";
import {
  createSeatAckClient, registerSeatAckHandler, signSeatAckReply, signSeatAckRequest, seatAckReplySigningInput,
  SAPPS_SEAT_ACK_PROTOCOL, SEAT_ACK_REPLY_DOMAIN, SeatAckRefused, SeatAckRequestSchema, type SeatAckDecision,
} from "../src/network/seatAck.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID, verifyDetached, type Signer } from "../src/identity/did.js";
import { multiaddr } from "@multiformats/multiaddr";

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

const HUB_ID = randomUUID();
const ok: SeatAckDecision = () => ({ status: "acked", seatBlocksTotal: 1 });
const abort = () => new AbortController().signal;

async function setup(decide: SeatAckDecision = ok, opts: { seednodeNow?: () => Date } = {}) {
  const hub = await peer();
  const seed = await peer();
  const seen: unknown[] = [];
  stops.push(await registerSeatAckHandler(seed.node, seed.signer, (r) => { seen.push(r); return decide(r); }, opts.seednodeNow ? { now: opts.seednodeNow } : {}));
  return { hub, seed, seen, client: createSeatAckClient(hub.node, hub.signer, { did: seed.did, addrs: seed.addrs }) };
}

describe("seat ACK", () => {
  it("a signed request gets a signed ACK; the Seednode saw the Hub's own DID", async () => {
    const { hub, client, seen } = await setup();
    const purchaseId = randomUUID();
    await expect(client({ purchaseId, hubId: HUB_ID, blocks: 1 }, abort())).resolves.toBeUndefined();
    expect(seen).toEqual([expect.objectContaining({ type: "SeatAckRequest", purchaseId, hubId: HUB_ID, hubDid: hub.did, blocks: 1 })]);
  });

  it("a refusal from the Seednode is SeatAckRefused with its reason", async () => {
    const { client } = await setup(() => ({ status: "rejected", reason: "Hub is banned" }));
    await expect(client({ purchaseId: randomUUID(), hubId: HUB_ID, blocks: 1 }, abort())).rejects.toThrow(/Hub is banned/);
  });

  it("a decision that throws is a refusal, not a hang", async () => {
    const onError = vi.fn();
    const hub = await peer();
    const seed = await peer();
    stops.push(await registerSeatAckHandler(seed.node, seed.signer, () => { throw new Error("disk full"); }, { onError }));
    const client = createSeatAckClient(hub.node, hub.signer, { did: seed.did, addrs: seed.addrs });
    await expect(client({ purchaseId: randomUUID(), hubId: HUB_ID, blocks: 1 }, abort())).rejects.toThrow(/could not record/);
    expect(onError).toHaveBeenCalled();
  });

  it("an impostor at the Seednode's address is refused before anything is sent", async () => {
    const { hub, seed } = await setup();
    const impostor = await peer();
    stops.push(await registerSeatAckHandler(impostor.node, impostor.signer, ok));
    const client = createSeatAckClient(hub.node, hub.signer, { did: seed.did, addrs: impostor.addrs });
    await expect(client({ purchaseId: randomUUID(), hubId: HUB_ID, blocks: 1 }, abort())).rejects.toThrow(/not the configured Seednode/);
  });

  it("the Seednode refuses a request signed for another Hub, and one from a far-off clock", async () => {
    const { hub, seed } = await setup(ok, { seednodeNow: () => new Date(Date.now() + 10 * 60_000) });
    const send = async (body: unknown) => {
      const stream = await hub.node.dialProtocol(multiaddr(seed.addrs[0]!), SAPPS_SEAT_ACK_PROTOCOL);
      await writeFrame(stream, JSON.stringify(body));
      return JSON.parse(await readFrame(stream, 8_192, AbortSignal.timeout(5_000)));
    };
    const fresh = signSeatAckRequest(hub.signer, { purchaseId: randomUUID(), hubId: HUB_ID, requestedAt: new Date().toISOString() });
    expect(await send(fresh)).toMatchObject({ status: "rejected", reason: expect.stringMatching(/clock/) });
    const other = keyPairSigner(generateKeyPair()); // signed by a key that is not the stream's peer
    const foreign = signSeatAckRequest(other, { purchaseId: randomUUID(), hubId: HUB_ID, requestedAt: new Date().toISOString() });
    expect(await send(foreign)).toMatchObject({ status: "rejected", reason: "stream peer is not the requesting Hub" });
    const tampered = { ...fresh, hubId: randomUUID() };
    expect(await send(tampered)).toMatchObject({ status: "rejected", reason: "bad signature" });
  });

  it("the client refuses a reply not signed by its Seednode, or for another purchase", async () => {
    const hub = await peer();
    const seed = await peer();
    const forger = keyPairSigner(generateKeyPair());
    let mode: "forged" | "other-purchase" = "forged";
    await seed.node.handle(SAPPS_SEAT_ACK_PROTOCOL, async (stream) => {
      const req = SeatAckRequestSchema.parse(JSON.parse(await readFrame(stream, 8_192, AbortSignal.timeout(5_000))));
      const base = { purchaseId: req.purchaseId, hubDid: req.hubDid, status: "acked" as const, seatBlocksTotal: 1, reason: null, repliedAt: new Date().toISOString() };
      const reply = mode === "forged"
        ? { ...signSeatAckReply(forger, base), seednodeDid: seed.did } // claims the Seednode's DID, signed by another key
        : signSeatAckReply(seed.signer, { ...base, purchaseId: randomUUID() });
      await writeFrame(stream, JSON.stringify(reply));
      await stream.close();
    });
    const client = createSeatAckClient(hub.node, hub.signer, { did: seed.did, addrs: seed.addrs });
    await expect(client({ purchaseId: randomUUID(), hubId: HUB_ID, blocks: 1 }, abort())).rejects.toThrow(/not signed by the configured Seednode/);
    mode = "other-purchase";
    await expect(client({ purchaseId: randomUUID(), hubId: HUB_ID, blocks: 1 }, abort())).rejects.toThrow(/another purchase/);
  });

  it("no Seednode at the address: a clear refusal; an abort stops the attempt", async () => {
    const hub = await peer();
    const gone = await peer();
    const addrs = gone.addrs;
    await stopNode(gone.node);
    const client = createSeatAckClient(hub.node, hub.signer, { did: gone.did, addrs });
    await expect(client({ purchaseId: randomUUID(), hubId: HUB_ID, blocks: 1 }, AbortSignal.timeout(3_000))).rejects.toBeInstanceOf(SeatAckRefused);
    const controller = new AbortController();
    controller.abort();
    await expect(client({ purchaseId: randomUUID(), hubId: HUB_ID, blocks: 1 }, controller.signal)).rejects.toThrow(/could not reach/);
  });

  it("signatures are domain-separated and cover every field", () => {
    const seed = keyPairSigner(generateKeyPair());
    const reply = signSeatAckReply(seed, { purchaseId: randomUUID(), hubDid: "did:key:z6MkHubOne", status: "acked", seatBlocksTotal: 2, reason: null, repliedAt: new Date().toISOString() });
    const { signature, ...unsigned } = reply;
    expect(verifyDetached(SEAT_ACK_REPLY_DOMAIN, reply.seednodeDid, seatAckReplySigningInput(unsigned), signature)).toBe(true);
    expect(verifyDetached(SEAT_ACK_REPLY_DOMAIN, reply.seednodeDid, seatAckReplySigningInput({ ...unsigned, seatBlocksTotal: 3 }), signature)).toBe(false);
    expect(verifyDetached("sapps.seat-ack-request.v1", reply.seednodeDid, seatAckReplySigningInput(unsigned), signature)).toBe(false);
    expect(() => createSeatAckClient({} as HubNode, seed, { did: "did:web:x", addrs: ["/ip4/1.2.3.4/tcp/1"] })).toThrow(SeatAckRefused);
    expect(() => createSeatAckClient({} as HubNode, seed, { did: reply.seednodeDid, addrs: [] })).toThrow(SeatAckRefused);
  });
});
