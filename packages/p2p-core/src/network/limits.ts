/**
 * Abuse limits for a node: connections, streams per protocol and request rate per peer.
 *
 * Every field has a safe default and a hard range. A value outside its range is refused at start-up
 * (InvalidNodeLimits), never clamped. Relay limits live in relay.ts; seat-grant caps in the Seednode.
 *
 * Stream caps are per connection (that is what libp2p counts). A peer may hold at most
 * `maxConnectionsPerPeer` connections, so its stream total per protocol is bounded by the product.
 */
import { z } from "zod";
import type { Connection, Stream } from "@libp2p/interface";
import { createRateLimiter, type RateLimiter } from "./rateLimit.js";

const int = (min: number, max: number, def: number) => z.number().int().min(min).max(max).default(def);

const streamCaps = (inbound: number, outbound: number) =>
  z.strictObject({ maxInbound: int(1, 1_000, inbound), maxOutbound: int(1, 1_000, outbound) }).prefault({});

const bucket = (burst: number, perSec: number) =>
  z.strictObject({ burst: int(1, 100_000, burst), perSec: z.number().min(0.01).max(100_000).default(perSec) }).prefault({});

export const NodeLimitsSchema = z.strictObject({
  /** Connections the node keeps at once. Past this, new inbound connections are refused. */
  maxConnections: int(1, 100_000, 300),
  /** Inbound connections still in their handshake. */
  maxIncomingPendingConnections: int(1, 10_000, 10),
  /** Connections one peer may hold. Past this, its extra inbound connections are closed. */
  maxConnectionsPerPeer: int(1, 1_000, 8),
  /** Inbound connections per second from one host (libp2p's own default is 5). */
  inboundConnectionThreshold: int(1, 10_000, 5),
  /** Address records a directory peer keeps (addrRecord.ts). Past this, a record from a new Seednode is refused; an update to a stored one is still taken. */
  maxDirectoryRecords: int(1, 1_000_000, 2_000),
  /** Open streams per connection, for each of our protocols. */
  streams: z.strictObject({
    b2b: streamCaps(8, 8),
    block: streamCaps(8, 8),
    seatAck: streamCaps(4, 4),
    status: streamCaps(2, 2),
    auth: streamCaps(2, 2),
    control: streamCaps(1, 1),
    addr: streamCaps(4, 4),
  }).prefault({}),
  /** Requests per peer: a burst, then `perSec` more each second. `maxPeers` bounds the table of peers. */
  rate: z.strictObject({
    b2b: bucket(60, 10),
    block: bucket(100, 50),
    seatAck: bucket(5, 0.5),
    status: bucket(5, 0.5),
    auth: bucket(5, 0.5),
    control: bucket(3, 0.2),
    addr: bucket(10, 0.5),
    maxPeers: int(1, 1_000_000, 10_000),
  }).prefault({}),
});
export type NodeLimits = z.infer<typeof NodeLimitsSchema>;
export type NodeLimitsInput = z.input<typeof NodeLimitsSchema>;

export class InvalidNodeLimits extends Error {
  readonly code = "InvalidNodeLimits";
  constructor(detail: string) {
    super(`InvalidNodeLimits: ${detail}`);
    this.name = "InvalidNodeLimits";
  }
}

/** Fill in defaults and check the ranges. Throws InvalidNodeLimits. */
export function parseNodeLimits(input: unknown = {}): NodeLimits {
  const r = NodeLimitsSchema.safeParse(input);
  if (!r.success) throw new InvalidNodeLimits(r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  return r.data;
}

/** The libp2p `handle` options for one protocol. */
export const streamOptions = (caps: { maxInbound: number; maxOutbound: number }) => ({
  maxInboundStreams: caps.maxInbound,
  maxOutboundStreams: caps.maxOutbound,
});

/** A per-peer limiter for one protocol, built from its limits. */
export const rateLimiterFor = (limits: NodeLimits, protocol: keyof NodeLimits["streams"], now?: () => number): RateLimiter =>
  createRateLimiter({ ...limits.rate[protocol], maxKeys: limits.rate.maxPeers, ...(now ? { now } : {}) });

/** The one refusal word every handler sends when a peer is over its rate. It says nothing about why. */
export const REFUSED = "refused";

/** The peer a handler is talking to, as the Noise handshake proved it. */
export const peerKey = (connection: Connection): string => connection.remotePeer.toString();

/** Abort a stream without a word. Used when even a refusal would cost work. */
export const dropStream = (stream: Stream): void => stream.abort(new Error(REFUSED));
