/**
 * B2B messages over libp2p streams.
 *
 * Sending: `createLibp2pTransport` is a `TransportFn`. It reaches the peer with the NAT fallback chain
 * (`connect`, P2P-012), writes the signed envelope as one frame on `/sapps/b2b/1.0.0`, and waits for the
 * receiver's answer. It resolves when the receiver says `accepted` or `duplicate` (already delivered).
 * Anything else throws, so `send()` queues the message and the drain loop retries it later.
 *
 * Receiving: `registerB2BHandler` answers incoming streams. It reads one frame, runs `receiveEnvelope`
 * (schema, signature, addressee, replay checks) and replies `accepted` or `rejected`.
 *
 * The peer on the stream must be the Hub that sent the message. The stream's peer id is proven by the
 * Noise handshake; it is turned into a DID and compared with the message's `fromHub`. A Hub cannot pass
 * on another Hub's signed message as its own.
 *
 * Framing, both directions: 4 bytes (big-endian) length, then that many bytes of UTF-8 JSON.
 */
import type Database from "better-sqlite3";
import type { Connection, Stream } from "@libp2p/interface";
import type { P2PCoreConfig } from "../config.js";
import type { EventBus } from "../messaging/bus.js";
import { receiveEnvelope, DispatchReceiveError, MAX_ENVELOPE_BYTES, type ReceiveContext, type TransportFn } from "../messaging/dispatch.js";
import { isReplayedB2BMessage } from "../messaging/schema.js";
import { requesterFromPeerId } from "../storage/blockPolicy.js";
import { connect, SAPPS_B2B_PROTOCOL, type ConnectContext } from "./nat.js";
import type { HubPeerRecord } from "./discovery.js";
import type { HubNode } from "./node.js";
import { upsertPeer } from "./peerCache.js";
import { parseNodeLimits, peerKey, rateLimiterFor, REFUSED, streamOptions, type NodeLimitsInput } from "./limits.js";

/**
 * The receiver's answer.
 *  - accepted:  stored and announced now.
 *  - duplicate: a valid message this Hub already has (same sender and transaction id). It was delivered
 *               before, maybe on an attempt whose answer was lost. The sender counts it as delivered.
 *  - rejected:  refused; the reason says why. The sender keeps the message queued and retries.
 */
export type B2BAck = { status: "accepted" } | { status: "duplicate" } | { status: "rejected"; reason: string };

export class B2BDeliveryError extends Error {
  constructor(detail: string, options?: { cause?: unknown }) {
    super(`B2BDeliveryError: ${detail}`, options);
    this.name = "B2BDeliveryError";
  }
}

const HEADER = 4;

export function encodeFrame(text: string): Uint8Array {
  const body = new TextEncoder().encode(text);
  const out = new Uint8Array(HEADER + body.length);
  new DataView(out.buffer).setUint32(0, body.length, false);
  out.set(body, HEADER);
  return out;
}

/**
 * Read one frame. Throws when the declared length is over `maxBytes` (before reading the body),
 * when the stream ends early, or when `signal` aborts.
 */
export async function readFrame(stream: Stream, maxBytes: number, signal: AbortSignal): Promise<string> {
  const it = stream[Symbol.asyncIterator]();
  // Chunks are kept as they come and joined once, so a slow drip costs O(n), not O(n^2).
  const chunks: Uint8Array[] = [];
  let total = 0;
  let need: number | null = null;

  const join = (): Uint8Array => {
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  };

  const onAbort = () => stream.abort(new Error("timed out"));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (need === null && total >= HEADER) {
        // Only the first chunks are joined, and only once: the header is 4 bytes.
        const head = join();
        chunks.length = 0;
        chunks.push(head);
        need = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(0, false);
        if (need > maxBytes) throw new Error(`frame of ${need} bytes is over the ${maxBytes} byte limit`);
      }
      if (need !== null && total >= HEADER + need) {
        return new TextDecoder("utf-8", { fatal: true }).decode(join().subarray(HEADER, HEADER + need));
      }
      const next = await it.next();
      if (next.done) throw new Error("stream ended before the frame was complete");
      const chunk = next.value.subarray();
      chunks.push(chunk);
      total += chunk.length;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
export async function writeFrame(stream: Stream, text: string): Promise<void> {
  if (!stream.send(encodeFrame(text))) await stream.onDrain();
}

// ── Sending ──────────────────────────────────────────────────────────────────

export type TransportOptions = {
  /** How long to wait for the receiver's answer after the message is written. */
  ackTimeoutMs?: number;
  /** Remember the peers whose records the transport finds, so island mode can dial them later. */
  peerCache?: Database.Database;
  /** For tests: replace the connection chain. */
  connectContext?: Omit<ConnectContext, "bus">;
};

/** A TransportFn that delivers over libp2p. Pass it as `transport` in the dispatch context. */
export function createLibp2pTransport(node: HubNode, config: P2PCoreConfig, bus: EventBus, options: TransportOptions = {}): TransportFn {
  const ackTimeoutMs = options.ackTimeoutMs ?? 10_000;

  return async (toHubDID, envelopeJson) => {
    const link = await connect(node, toHubDID, config, {
      bus,
      ...(options.peerCache ? { onRecord: (r: HubPeerRecord) => upsertPeer(options.peerCache!, r, { ttlHours: config.peerCacheTTLHours }) } : {}),
      ...options.connectContext,
    });
    if (!link) throw new B2BDeliveryError("peer unreachable");

    const { stream } = link;
    try {
      await writeFrame(stream, envelopeJson);
      const answer = await readFrame(stream, 64 * 1024, AbortSignal.timeout(ackTimeoutMs));
      const ack = JSON.parse(answer) as Partial<B2BAck>;
      if (ack.status === "accepted" || ack.status === "duplicate") return;
      if (ack.status === "rejected") throw new B2BDeliveryError(`receiver rejected the message: ${String((ack as { reason?: unknown }).reason ?? "no reason")}`);
      throw new B2BDeliveryError("receiver sent an answer that is not an acknowledgement");
    } catch (error) {
      stream.abort(error instanceof Error ? error : new Error(String(error)));
      throw error instanceof B2BDeliveryError ? error : new B2BDeliveryError("no acknowledgement from the receiver", { cause: error });
    } finally {
      await stream.close().catch(() => {});
    }
  };
}

// ── Receiving ────────────────────────────────────────────────────────────────

/** The `fromHub` an envelope says it carries, or null. Not trusted: only used to turn a stranger away early. */
function claimedSender(envelopeJson: string): string | null {
  try {
    const inner = JSON.parse((JSON.parse(envelopeJson) as { payload: string }).payload) as { fromHub?: unknown };
    return typeof inner.fromHub === "string" ? inner.fromHub : null;
  } catch {
    return null;
  }
}

export type HandlerOptions = {
  /** How long a peer has to send its message once the stream is open. */
  readTimeoutMs?: number;
  maxBytes?: number;
  /** Stream and rate caps (limits.ts). Unset fields take the safe defaults. */
  limits?: NodeLimitsInput;
  /** Clock for the rate limiter, in ms. For tests. */
  clock?: () => number;
};

/**
 * Start answering B2B streams on this node. Returns a function that stops it.
 * `ctx` is the same ReceiveContext `receiveEnvelope` takes (hubDid, bus, replayGuard, ...).
 */
export async function registerB2BHandler(node: HubNode, ctx: ReceiveContext, options: HandlerOptions = {}): Promise<() => Promise<void>> {
  const readTimeoutMs = options.readTimeoutMs ?? 10_000;
  const maxBytes = options.maxBytes ?? MAX_ENVELOPE_BYTES;

  const reply = async (stream: Stream, ack: B2BAck) => {
    try {
      await writeFrame(stream, JSON.stringify(ack));
    } catch {
      /* the sender is gone: nothing to tell */
    }
  };

  const limits = parseNodeLimits(options.limits);
  const limiter = rateLimiterFor(limits, "b2b", options.clock);

  await node.handle(SAPPS_B2B_PROTOCOL, async (stream: Stream, connection: Connection) => {
    try {
      // Over its rate: the fixed refusal, before anything is read or checked.
      if (!limiter.allow(peerKey(connection))) return await reply(stream, { status: "rejected", reason: REFUSED });
      let json: string;
      try {
        json = await readFrame(stream, maxBytes, AbortSignal.timeout(readTimeoutMs));
      } catch (error) {
        stream.abort(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      // The stream's peer must be the Hub that sent the message: a Hub may not hand over a message
      // another Hub signed. Checked BEFORE receiveEnvelope, which records the message as seen and
      // announces it. The `fromHub` read here is untrusted; receiveEnvelope verifies the signature.
      const peer = requesterFromPeerId(connection.remotePeer);
      if (peer === null || peer.did !== claimedSender(json)) {
        ctx.bus.emit("BusError", { event: "B2BStream", error: new Error("stream peer is not the sending Hub") });
        return await reply(stream, { status: "rejected", reason: "stream peer is not the sending Hub" });
      }

      try {
        receiveEnvelope(json, ctx);
      } catch (error) {
        // Seen before: the replay check runs only after every other check passed, so this is a
        // genuine message from this sender that was already delivered. Say so; nothing is applied twice.
        if (error instanceof DispatchReceiveError && isReplayedB2BMessage(error.cause)) {
          return await reply(stream, { status: "duplicate" });
        }
        return await reply(stream, { status: "rejected", reason: error instanceof Error ? error.message : "invalid message" });
      }
      await reply(stream, { status: "accepted" });
    } finally {
      await stream.close().catch(() => {});
    }
  }, { runOnLimitedConnection: true, ...streamOptions(limits.streams.b2b) }); // Hubs are reached through a Seednode relay; the relay's data and time limits still apply

  return async () => {
    await node.unhandle(SAPPS_B2B_PROTOCOL);
  };
}
