/**
 * Block exchange between Hubs over the Hub's own libp2p node (`/sapps/block/1.0.0`): TASK-P2P-021.
 *
 * Helia 7 cannot be handed the Hub's node, and bitswap serves any block it holds to any peer, so
 * neither is used for the network. This protocol is the one way a remote peer can read a block:
 *
 *   Client                                  Server
 *    │ BlockRequest { cid }                  │
 *    ├──────────────────────────────────────►│ who is asking: the DID the Noise handshake proved
 *    │                                       │ serveBlock(store, cid, that DID): the block policy decides
 *    │ BlockReply ok { data } | unavailable  │
 *    │◄──────────────────────────────────────┤
 *    │ checks: the peer is the Hub it dialed, the bytes hash to the CID
 *
 * A DID inside a request is never trusted, and there is none to send. A missing block, a denied
 * block and a bad request all get the same `unavailable` answer, so a peer cannot probe what exists.
 * One frame each way (4-byte length, UTF-8 JSON; see b2bTransport.ts), block bytes in base64.
 * The client only returns the bytes: whether to keep them is the caller's choice (a Hub must not
 * store another Hub's private blocks, and this protocol never hands them out anyway).
 */
import { multiaddr } from "@multiformats/multiaddr";
import type { Connection, Stream } from "@libp2p/interface";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { z } from "zod";
import { requesterFromPeerId, serveBlock, type ClassifiedStore } from "../storage/blockPolicy.js";
import { readFrame, writeFrame } from "./b2bTransport.js";
import type { HubNode } from "./node.js";
import { parseNodeLimits, peerKey, rateLimiterFor, streamOptions, type NodeLimitsInput } from "./limits.js";

export const SAPPS_BLOCK_PROTOCOL = "/sapps/block/1.0.0";
/** The largest block this protocol carries. */
export const MAX_BLOCK_BYTES = 1024 * 1024;
const MAX_REQUEST_FRAME = 1024;
/** base64 grows bytes by 4/3, plus the JSON around it. */
const MAX_REPLY_FRAME = Math.ceil(MAX_BLOCK_BYTES / 3) * 4 + 256;

export const BlockRequestSchema = z.strictObject({ type: z.literal("BlockRequest"), cid: z.string().min(1).max(200) });
export const BlockReplySchema = z.discriminatedUnion("status", [
  z.strictObject({ type: z.literal("BlockReply"), status: z.literal("ok"), data: z.base64().max(MAX_REPLY_FRAME) }),
  z.strictObject({ type: z.literal("BlockReply"), status: z.literal("unavailable") }),
]);

/** The block could not be had from that Hub: not there, not for us, unreachable, or a bad answer. */
export class BlockUnavailable extends Error {
  constructor(detail: string) {
    super(`BlockUnavailable: ${detail}`);
    this.name = "BlockUnavailable";
  }
}

/** A raw sha2-256 CID, the only kind this Hub stores (see putBlock). Anything else: null. */
function parseRawCid(text: string): CID | null {
  try {
    const cid = CID.parse(text);
    return cid.version === 1 && cid.code === raw.code && cid.multihash.code === sha256.code ? cid : null;
  } catch {
    return null;
  }
}

async function matches(cid: CID, bytes: Uint8Array): Promise<boolean> {
  const digest = (await sha256.digest(bytes)).digest;
  const want = cid.multihash.digest;
  return digest.length === want.length && digest.every((v, i) => v === want[i]);
}

// ── Server ───────────────────────────────────────────────────────────────────

/** Answer block requests from other Hubs, through the block policy only. Returns a function that stops it. */
export async function registerBlockHandler(
  node: HubNode,
  store: ClassifiedStore,
  opts: { readTimeoutMs?: number; onError?: (error: unknown) => void; limits?: NodeLimitsInput; clock?: () => number } = {},
): Promise<() => Promise<void>> {
  const unavailable = JSON.stringify({ type: "BlockReply", status: "unavailable" });
  const limits = parseNodeLimits(opts.limits);
  const limiter = rateLimiterFor(limits, "block", opts.clock);

  await node.handle(SAPPS_BLOCK_PROTOCOL, async (stream: Stream, connection: Connection) => {
    try {
      let answer = unavailable;
      // Over its rate: the same `unavailable` answer as a missing block, with no read and no store lookup.
      if (!limiter.allow(peerKey(connection))) {
        await writeFrame(stream, answer).catch(() => {});
        return;
      }
      try {
        const req = BlockRequestSchema.safeParse(JSON.parse(await readFrame(stream, MAX_REQUEST_FRAME, AbortSignal.timeout(opts.readTimeoutMs ?? 10_000))));
        const cid = req.success ? parseRawCid(req.data.cid) : null;
        if (cid) {
          // The asker is the peer the Noise handshake proved, never a name it gives.
          const bytes = await serveBlock(store, cid, requesterFromPeerId(connection.remotePeer));
          if (bytes.length <= MAX_BLOCK_BYTES) answer = JSON.stringify({ type: "BlockReply", status: "ok", data: Buffer.from(bytes).toString("base64") });
        }
      } catch {
        // Not there, not allowed, or not a request: the same answer for all of them.
      }
      try {
        await writeFrame(stream, answer);
      } catch (error) {
        opts.onError?.(error);
      }
    } finally {
      await stream.close().catch(() => {});
    }
  }, streamOptions(limits.streams.block));
  return async () => {
    await node.unhandle(SAPPS_BLOCK_PROTOCOL);
  };
}

// ── Client ───────────────────────────────────────────────────────────────────

export type BlockSource = {
  /** The Hub that must answer: the Noise handshake has to prove this DID. */
  did: string;
  /** Where to dial it. Tried in order. */
  addrs: string[];
};

/** Ask one Hub for one block. Resolves to bytes that hash to `cid`; throws BlockUnavailable otherwise. */
export async function fetchBlock(node: HubNode, source: BlockSource, cid: CID, signal: AbortSignal): Promise<Uint8Array> {
  if (!parseRawCid(cid.toString())) throw new BlockUnavailable("only raw sha2-256 CIDs are exchanged");
  if (!source.did.startsWith("did:key:") || source.addrs.length === 0) throw new BlockUnavailable("a source needs a did:key DID and at least one address");

  let lastError: unknown = null;
  for (const addr of source.addrs) {
    if (signal.aborted) break;
    let stream: Stream;
    try {
      const connection = await node.dial(multiaddr(addr), { signal });
      if (requesterFromPeerId(connection.remotePeer)?.did !== source.did) throw new BlockUnavailable("the peer at that address is not the Hub asked for");
      stream = await connection.newStream(SAPPS_BLOCK_PROTOCOL, { signal });
    } catch (error) {
      if (error instanceof BlockUnavailable) throw error;
      lastError = error;
      continue;
    }
    try {
      await writeFrame(stream, JSON.stringify({ type: "BlockRequest", cid: cid.toString() }));
      const reply = BlockReplySchema.safeParse(JSON.parse(await readFrame(stream, MAX_REPLY_FRAME, signal)));
      if (!reply.success) throw new BlockUnavailable("the answer is not a block reply");
      if (reply.data.status === "unavailable") throw new BlockUnavailable("that Hub does not give this block to this Hub");
      const bytes = Uint8Array.from(Buffer.from(reply.data.data, "base64"));
      if (bytes.length > MAX_BLOCK_BYTES || !(await matches(cid, bytes))) throw new BlockUnavailable("the bytes do not match the CID");
      return bytes;
    } catch (error) {
      stream.abort(error instanceof Error ? error : new Error(String(error)));
      throw error instanceof BlockUnavailable ? error : new BlockUnavailable(`no valid answer (${error instanceof Error ? error.message : String(error)})`);
    } finally {
      await stream.close().catch(() => {});
    }
  }
  throw new BlockUnavailable(`could not reach that Hub${lastError instanceof Error ? ` (${lastError.message})` : ""}`);
}
