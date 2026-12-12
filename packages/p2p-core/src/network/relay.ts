/**
 * Circuit relay v2, Seednode side and Hub side.
 *
 *  - The Seednode runs the relay server with the limits below (`createNode(..., { relayServer })`).
 *  - A Hub reserves a slot on the Seednode (`createNode(..., { reserveOnSeednodes: true })`), waits for it
 *    with `waitForRelayReservation`, and then lists its `/p2p-circuit` address in `getMultiaddrs()`.
 *  - A client reaches the Hub with the NAT chain's last step (nat.ts), which dials
 *    `<seednode>/p2p-circuit/p2p/<hub>` and checks the peer it reached.
 *
 * Every limit is explicit. libp2p's own defaults (128 KiB per circuit) are below the 1 MiB B2B envelope.
 */
import { z } from "zod";
import { circuitRelayServer } from "@libp2p/circuit-relay-v2";
import { MAX_ENVELOPE_BYTES } from "../messaging/dispatch.js";
import type { HubNode } from "./node.js";

/**
 * Smallest per-circuit data limit allowed: one full envelope, its 4 byte frame header, and room for the
 * Noise (16 bytes per 64 KiB record) and Yamux (12 bytes per frame) overhead that the relay also counts.
 */
export const MIN_RELAY_DATA_LIMIT_BYTES = MAX_ENVELOPE_BYTES + 128 * 1024;

export const RelayLimitsSchema = z.strictObject({
  /** Hubs that may hold a slot at once. A new Hub is refused when the table is full. */
  maxReservations: z.number().int().min(1).max(10_000).default(64),
  /** How long a slot lasts before the Hub must renew it. */
  reservationTtlMs: z.number().int().min(60_000).max(86_400_000).default(3_600_000),
  /** Bytes one relayed connection may carry, per direction. Default 2 MiB: the 1 MiB envelope with room to spare. */
  dataLimitBytes: z.number().int().min(MIN_RELAY_DATA_LIMIT_BYTES).max(64 * 1024 * 1024).default(2 * 1024 * 1024),
  /** How long one relayed connection may stay open. */
  durationLimitMs: z.number().int().min(1_000).max(3_600_000).default(120_000),
  /** Relay requests being handled at once, inbound (from clients) and outbound (to Hubs). */
  maxInboundHopStreams: z.number().int().min(1).max(10_000).default(64),
  maxOutboundStopStreams: z.number().int().min(1).max(10_000).default(64),
});
export type RelayLimits = z.infer<typeof RelayLimitsSchema>;
export type RelayLimitsInput = z.input<typeof RelayLimitsSchema>;

export class InvalidRelayLimits extends Error {
  readonly code = "InvalidRelayLimits";
  constructor(detail: string) {
    super(`InvalidRelayLimits: ${detail}`);
    this.name = "InvalidRelayLimits";
  }
}

export class RelayReservationFailed extends Error {
  readonly code = "RelayReservationFailed";
  constructor(detail: string) {
    super(`RelayReservationFailed: ${detail}`);
    this.name = "RelayReservationFailed";
  }
}

/** Fill in defaults and check the bounds. Throws InvalidRelayLimits. */
export function parseRelayLimits(input: unknown = {}): RelayLimits {
  const r = RelayLimitsSchema.safeParse(input);
  if (!r.success) throw new InvalidRelayLimits(r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  return r.data;
}

/** The libp2p `relay` service for the Seednode. */
export function relayServerService(limits: RelayLimits) {
  return circuitRelayServer({
    reservations: {
      maxReservations: limits.maxReservations,
      reservationTtl: limits.reservationTtlMs,
      defaultDataLimit: BigInt(limits.dataLimitBytes),
      defaultDurationLimit: limits.durationLimitMs,
      applyDefaultLimit: true,
    },
    maxInboundHopStreams: limits.maxInboundHopStreams,
    maxOutboundStopStreams: limits.maxOutboundStopStreams,
  });
}

/** The listen address that makes a node reserve a slot on this Seednode. Needs a `/p2p/<id>` in the endpoint. */
export function circuitListenAddr(seednodeEndpoint: string): string {
  const base = seednodeEndpoint.replace(/\/p2p-circuit\/?$/, "");
  if (!/\/p2p\/[^/]+$/.test(base)) throw new RelayReservationFailed(`Seednode endpoint has no /p2p/<peer id>: ${base}`);
  return `${base}/p2p-circuit`;
}

/**
 * The listen address that starts the WebRTC listener behind a Seednode slot. @libp2p/webrtc 7.x only
 * listens on addresses that contain `/webrtc`, so `<seednode>/p2p-circuit` alone never starts it.
 * The signalling protocol runs over the limited relay connection (libp2p sets `runOnLimitedConnection`
 * on it itself), so no limit is raised here.
 */
export const webrtcCircuitListenAddr = (seednodeEndpoint: string): string => `${circuitListenAddr(seednodeEndpoint)}/webrtc`;

/** The circuit addresses this node holds right now (empty until a reservation succeeds). */
export const relayAddrs = (node: HubNode): string[] => node.getMultiaddrs().map((a) => a.toString()).filter((a) => a.includes("/p2p-circuit"));

/** Wait until the node holds a slot on a Seednode, and return its circuit addresses. Throws RelayReservationFailed on timeout. */
export async function waitForRelayReservation(node: HubNode, timeoutMs: number): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const addrs = relayAddrs(node);
    if (addrs.length > 0) return addrs;
    if (Date.now() >= deadline) throw new RelayReservationFailed(`no slot on a Seednode within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
