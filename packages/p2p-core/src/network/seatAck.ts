/**
 * Seat-block acknowledgement between a Hub and a Seednode, over libp2p (`/sapps/seat-ack/1.0.0`).
 *
 *   Hub                                   Seednode
 *    │ SeatAckRequest (signed by the Hub)  │
 *    ├────────────────────────────────────►│ checks: schema, stream peer = hubDid, signature, clock
 *    │                                     │ decide(request)  → records the block (idempotent by purchaseId)
 *    │ SeatAckReply (signed by the Seednode)│
 *    │◄────────────────────────────────────┤
 *    │ checks: schema, the Seednode DID it trusts, purchaseId, signature
 *
 * The Hub's seats unlock only on a reply that is `acked`, signed by the Seednode DID in the Hub's
 * config, for this purchase. The Noise handshake also proves who is on each end of the stream, and
 * both checks must agree. One frame each way (4-byte length, UTF-8 JSON; see b2bTransport.ts).
 *
 * The Seednode's decision is injected (`decide`); this file has no storage and no business rules.
 * Nothing here carries money, user data or anything about an agent: hub id, DIDs, a block count, times.
 */
import { multiaddr } from "@multiformats/multiaddr";
import type { Connection, Stream } from "@libp2p/interface";
import { z } from "zod";
import { publicKeyToDID, signDetachedWith, verifyDetached, type Signer } from "../identity/did.js";
import { requesterFromPeerId } from "../storage/blockPolicy.js";
import { readFrame, writeFrame } from "./b2bTransport.js";
import type { HubNode } from "./node.js";
import { dropStream, parseNodeLimits, peerKey, rateLimiterFor, streamOptions, type NodeLimitsInput } from "./limits.js";

export const SAPPS_SEAT_ACK_PROTOCOL = "/sapps/seat-ack/1.0.0";
export const SEAT_ACK_REQUEST_DOMAIN = "sapps.seat-ack-request.v1";
export const SEAT_ACK_REPLY_DOMAIN = "sapps.seat-ack-reply.v1";
/** A request older or newer than this (by the Seednode's clock) is refused. */
export const SEAT_ACK_MAX_SKEW_MS = 5 * 60_000;
const MAX_FRAME = 8 * 1024;

const did = z.string().startsWith("did:key:").max(200);
const sig = z.string().regex(/^[0-9a-f]{128}$/);

export const SeatAckRequestSchema = z.strictObject({
  type: z.literal("SeatAckRequest"),
  purchaseId: z.uuid(),
  hubId: z.uuid(),
  hubDid: did,
  blocks: z.literal(1),
  requestedAt: z.iso.datetime(),
  signature: sig,
});
export type SeatAckRequest = z.infer<typeof SeatAckRequestSchema>;

export const SeatAckReplySchema = z.strictObject({
  type: z.literal("SeatAckReply"),
  purchaseId: z.uuid(),
  hubDid: did,
  seednodeDid: did,
  status: z.enum(["acked", "rejected"]),
  /** All blocks the Seednode now holds for this Hub (acked), or null (rejected). */
  seatBlocksTotal: z.number().int().positive().nullable(),
  reason: z.string().max(200).nullable(),
  repliedAt: z.iso.datetime(),
  signature: sig,
});
export type SeatAckReply = z.infer<typeof SeatAckReplySchema>;

/** The exact text each side signs: every field but the signature, in a fixed order. */
export const seatAckRequestSigningInput = (r: Omit<SeatAckRequest, "signature">): string =>
  JSON.stringify([r.type, r.purchaseId, r.hubId, r.hubDid, r.blocks, r.requestedAt]);
export const seatAckReplySigningInput = (r: Omit<SeatAckReply, "signature">): string =>
  JSON.stringify([r.type, r.purchaseId, r.hubDid, r.seednodeDid, r.status, r.seatBlocksTotal, r.reason, r.repliedAt]);

export function signSeatAckRequest(signer: Signer, r: { purchaseId: string; hubId: string; requestedAt: string }): SeatAckRequest {
  const unsigned = { type: "SeatAckRequest" as const, purchaseId: r.purchaseId, hubId: r.hubId, hubDid: publicKeyToDID(signer.publicKey), blocks: 1 as const, requestedAt: r.requestedAt };
  return { ...unsigned, signature: signDetachedWith(signer, SEAT_ACK_REQUEST_DOMAIN, seatAckRequestSigningInput(unsigned)) };
}

export function signSeatAckReply(signer: Signer, r: Omit<SeatAckReply, "type" | "seednodeDid" | "signature">): SeatAckReply {
  const unsigned = { type: "SeatAckReply" as const, ...r, seednodeDid: publicKeyToDID(signer.publicKey) };
  return { ...unsigned, signature: signDetachedWith(signer, SEAT_ACK_REPLY_DOMAIN, seatAckReplySigningInput(unsigned)) };
}

export class SeatAckRefused extends Error {
  constructor(detail: string) {
    super(`SeatAckRefused: ${detail}`);
    this.name = "SeatAckRefused";
  }
}

// ── Hub side ─────────────────────────────────────────────────────────────────

export type SeednodeContact = {
  /** The only Seednode whose reply this Hub accepts. */
  did: string;
  /** Where to dial it, e.g. "/ip4/203.0.113.9/tcp/4001/p2p/12D3Koo...". Tried in order. */
  addrs: string[];
};

/**
 * A seat-ACK function for hub-tenancy `purchaseSeatBlock`: sends one signed request to the
 * Seednode and resolves only on its signed `acked` reply. Throws SeatAckRefused for a refusal or
 * any reply that does not check out; aborting `signal` ends the attempt.
 */
export function createSeatAckClient(node: HubNode, signer: Signer, seednode: SeednodeContact, opts: { now?: () => Date } = {}) {
  if (!seednode.did.startsWith("did:key:") || seednode.addrs.length === 0) throw new SeatAckRefused("a Seednode needs a did:key DID and at least one address");
  const now = opts.now ?? (() => new Date());
  return async (request: { purchaseId: string; hubId: string; blocks: 1 }, signal: AbortSignal): Promise<void> => {
    const signed = signSeatAckRequest(signer, { purchaseId: request.purchaseId, hubId: request.hubId, requestedAt: now().toISOString() });
    let lastError: unknown = null;
    for (const addr of seednode.addrs) {
      if (signal.aborted) break;
      let stream: Stream;
      try {
        const connection = await node.dial(multiaddr(addr), { signal });
        // The Noise handshake proved who answered; it must be the Seednode this Hub trusts.
        if (requesterFromPeerId(connection.remotePeer)?.did !== seednode.did) {
          throw new SeatAckRefused("the peer at that address is not the configured Seednode");
        }
        stream = await connection.newStream(SAPPS_SEAT_ACK_PROTOCOL, { signal });
      } catch (error) {
        if (error instanceof SeatAckRefused) throw error;
        lastError = error;
        continue;
      }
      try {
        await writeFrame(stream, JSON.stringify(signed));
        const reply = SeatAckReplySchema.safeParse(JSON.parse(await readFrame(stream, MAX_FRAME, signal)));
        if (!reply.success) throw new SeatAckRefused("the Seednode's reply is not a seat ACK");
        const r = reply.data;
        const { signature, ...unsigned } = r;
        if (r.seednodeDid !== seednode.did || !verifyDetached(SEAT_ACK_REPLY_DOMAIN, seednode.did, seatAckReplySigningInput(unsigned), signature)) {
          throw new SeatAckRefused("the reply is not signed by the configured Seednode");
        }
        if (r.purchaseId !== request.purchaseId || r.hubDid !== signed.hubDid) throw new SeatAckRefused("the reply is for another purchase");
        if (r.status !== "acked") throw new SeatAckRefused(r.reason ?? "the Seednode refused the purchase");
        return;
      } catch (error) {
        stream.abort(error instanceof Error ? error : new Error(String(error)));
        throw error instanceof SeatAckRefused ? error : new SeatAckRefused(`no valid answer from the Seednode (${error instanceof Error ? error.message : String(error)})`);
      } finally {
        await stream.close().catch(() => {});
      }
    }
    throw new SeatAckRefused(`could not reach the Seednode${lastError instanceof Error ? ` (${lastError.message})` : ""}`);
  };
}

// ── Seednode side ────────────────────────────────────────────────────────────

/** What the Seednode does with a request that checked out. Must not throw for a normal refusal. */
export type SeatAckDecision = (request: SeatAckRequest) => { status: "acked"; seatBlocksTotal: number } | { status: "rejected"; reason: string };

/** Answer seat-ACK streams on a Seednode. Returns a function that stops it. */
export async function registerSeatAckHandler(
  node: HubNode,
  signer: Signer,
  decide: SeatAckDecision,
  opts: {
    now?: () => Date;
    readTimeoutMs?: number;
    onError?: (error: unknown) => void;
    /** Stream and per-peer rate caps (limits.ts). Unset fields take the safe defaults. */
    limits?: NodeLimitsInput;
    /** A cap on all peers together (the Seednode's global grant rate). Called only after the per-peer check passes. */
    admit?: () => boolean;
  } = {},
): Promise<() => Promise<void>> {
  const now = opts.now ?? (() => new Date());
  const limits = parseNodeLimits(opts.limits);
  const limiter = rateLimiterFor(limits, "seatAck", () => now().getTime());
  const reply = async (stream: Stream, r: Omit<SeatAckReply, "type" | "seednodeDid" | "signature" | "repliedAt">) => {
    try {
      await writeFrame(stream, JSON.stringify(signSeatAckReply(signer, { ...r, repliedAt: now().toISOString() })));
    } catch (error) {
      opts.onError?.(error);
    }
  };
  const refuse = (stream: Stream, purchaseId: string, hubDid: string, reason: string) =>
    reply(stream, { purchaseId, hubDid, status: "rejected", seatBlocksTotal: null, reason });

  await node.handle(SAPPS_SEAT_ACK_PROTOCOL, async (stream: Stream, connection: Connection) => {
    try {
      // Over its rate: drop the stream. Nothing is read, verified, signed or stored for it
      // (a signed refusal would cost the Seednode more than the flooder's request cost).
      if (!limiter.allow(peerKey(connection)) || (opts.admit && !opts.admit())) return dropStream(stream);
      let raw: unknown;
      try {
        raw = JSON.parse(await readFrame(stream, MAX_FRAME, AbortSignal.timeout(opts.readTimeoutMs ?? 10_000)));
      } catch (error) {
        stream.abort(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const parsed = SeatAckRequestSchema.safeParse(raw);
      if (!parsed.success) return void stream.abort(new Error("not a seat-ACK request")); // no ids to sign a refusal for
      const req = parsed.data;
      const { signature, ...unsigned } = req;
      if (requesterFromPeerId(connection.remotePeer)?.did !== req.hubDid) return await refuse(stream, req.purchaseId, req.hubDid, "stream peer is not the requesting Hub");
      if (!verifyDetached(SEAT_ACK_REQUEST_DOMAIN, req.hubDid, seatAckRequestSigningInput(unsigned), signature)) return await refuse(stream, req.purchaseId, req.hubDid, "bad signature");
      if (Math.abs(now().getTime() - Date.parse(req.requestedAt)) > SEAT_ACK_MAX_SKEW_MS) return await refuse(stream, req.purchaseId, req.hubDid, "request time is too far from the Seednode's clock");
      let decision: ReturnType<SeatAckDecision>;
      try {
        decision = decide(req);
      } catch (error) {
        opts.onError?.(error);
        return await refuse(stream, req.purchaseId, req.hubDid, "the Seednode could not record the purchase");
      }
      await reply(stream, decision.status === "acked"
        ? { purchaseId: req.purchaseId, hubDid: req.hubDid, status: "acked", seatBlocksTotal: decision.seatBlocksTotal, reason: null }
        : { purchaseId: req.purchaseId, hubDid: req.hubDid, status: "rejected", seatBlocksTotal: null, reason: decision.reason.slice(0, 200) });
    } finally {
      await stream.close().catch(() => {});
    }
  }, streamOptions(limits.streams.seatAck));
  return async () => {
    await node.unhandle(SAPPS_SEAT_ACK_PROTOCOL);
  };
}
