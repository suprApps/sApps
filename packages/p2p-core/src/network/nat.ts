/**
 * NAT traversal fallback chain: TASK-P2P-012.
 *
 * To reach a peer by DID, try in order:
 *   1. direct / STUN   (config.natTimeouts.stunMs)
 *   2. TURN            (config.natTimeouts.turnMs)
 *   3. Seednode relay  (config.natTimeouts.seednodeMs)
 * The first step that connects and opens the protocol stream wins. If all three fail,
 * `NATTraversalFailed` goes out on the bus and `connect` returns null. It never throws for
 * a network failure, and it never touches local Hub operation.
 *
 * Each step is a `Dialer`, so tests can force any step to fail. The default dialers sit on a
 * libp2p node. One limit: libp2p fixes its ICE servers when the node is created, so the default
 * TURN step cannot force a relay-only attempt. It retries the peer's WebRTC endpoints with the
 * node's full ICE list (STUN and TURN) and the longer TURN window, and it is skipped when no
 * TURN server is configured.
 */
import { multiaddr } from "@multiformats/multiaddr";
import { publicKeyFromRaw } from "@libp2p/crypto/keys";
import { peerIdFromPublicKey, peerIdFromString } from "@libp2p/peer-id";
import type { Connection, Stream } from "@libp2p/interface";
import type { P2PCoreConfig } from "../config.js";
import { didToPublicKey } from "../identity/did.js";
import type { EventBus } from "../messaging/bus.js";
import { findPeer, type HubPeerRecord } from "./discovery.js";
import type { HubNode } from "./node.js";

/** Protocol name for hub-to-hub B2B streams. */
export const SAPPS_B2B_PROTOCOL = "/sapps/b2b/1.0.0";

export const NAT_STAGES = ["stun", "turn", "seednode"] as const;
export type NatStage = (typeof NAT_STAGES)[number];

export type DialTarget = {
  /** The peer's libp2p id, derived from its DID. */
  peerId: string;
  /** Addresses the peer announced, if any were found. */
  endpoints: string[];
};

/** Open a connection to the target, or reject. Must stop when `signal` aborts. */
export type Dialer = (target: DialTarget, signal: AbortSignal) => Promise<Connection>;
export type NatDialers = Record<NatStage, Dialer>;
export type Resolver = (peerDID: string, peerId: string) => Promise<string[]>;

/** The dialed connection is to a different peer than the one asked for (review M7). */
export class WrongPeer extends Error {
  readonly code = "WrongPeer";
  constructor(expected: string) {
    super(`WrongPeer: the connection reached a peer other than ${expected}`);
    this.name = "WrongPeer";
  }
}

export type NatConnection = { stream: Stream; via: NatStage };

export type ConnectContext = {
  bus: EventBus;
  /** Replace the default dialers (tests, or a different transport). */
  dialers?: NatDialers;
  /** Find the peer's endpoints. Default: a DHT lookup (see discovery.ts), then the node's peer store. */
  resolve?: Resolver;
  protocol?: string;
  /** Called with every verified record the default resolver finds, so the caller can remember the peer. */
  onRecord?: (record: HubPeerRecord) => void;
};

/** The libp2p id a hub's did:key maps to. The node and the DID share one Ed25519 key. */
export function peerIdFromDid(did: string): string {
  return peerIdFromPublicKey(publicKeyFromRaw(didToPublicKey(did)) as Parameters<typeof peerIdFromPublicKey>[0]).toString();
}

const isTurn = (url: string) => /^turns?:/i.test(url);
export const turnServers = (config: Pick<P2PCoreConfig, "iceServers">) =>
  config.iceServers.filter((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]).some(isTurn));

// An address is complete when it ends in the target peer. A relay address from the peer store ends in `/p2p-circuit`
// or `/p2p-circuit/webrtc`: its only `/p2p/` names the relay, not the target, so the target is added.
const withPeer = (addr: string, peerId: string) => (/\/p2p\/[^/]+\/?$/.test(addr) ? addr : `${addr.replace(/\/$/, "")}/p2p/${peerId}`);

async function dialFirst(node: HubNode, addrs: string[], signal: AbortSignal): Promise<Connection> {
  if (addrs.length === 0) throw new Error("no address to dial");
  return Promise.any(addrs.map((a) => node.dial(multiaddr(a), { signal }))).catch((e: AggregateError) => {
    throw new Error(e.errors?.[0]?.message ?? "dial failed");
  });
}

/** The dialers that run on a real libp2p node. */
export function defaultDialers(node: HubNode, config: P2PCoreConfig): NatDialers {
  return {
    stun: (t, signal) => dialFirst(node, t.endpoints.map((a) => withPeer(a, t.peerId)), signal),
    turn: (t, signal) => {
      if (turnServers(config).length === 0) return Promise.reject(new Error("no TURN server configured"));
      const rtc = t.endpoints.filter((a) => a.includes("/webrtc")).map((a) => withPeer(a, t.peerId));
      if (rtc.length === 0) return Promise.reject(new Error("peer has no WebRTC endpoint"));
      return dialFirst(node, rtc, signal);
    },
    seednode: (t, signal) => {
      if (config.seednodeEndpoints.length === 0) return Promise.reject(new Error("no Seednode configured"));
      const via = config.seednodeEndpoints.map((s) => `${s.replace(/\/p2p-circuit\/?$/, "")}/p2p-circuit/p2p/${t.peerId}`);
      return dialFirst(node, via, signal);
    },
  };
}

function defaultResolver(node: HubNode, config: P2PCoreConfig, onRecord?: (record: HubPeerRecord) => void): Resolver {
  return async (did, peerId) => {
    const found = new Set<string>();
    try {
      const record = await findPeer(node, did, { timeoutMs: config.dhtQueryTimeoutMs });
      record?.publicEndpoints.forEach((a) => found.add(a));
      if (record) onRecord?.(record);
    } catch {
      /* the DHT may be unreachable: fall back to what the node already knows */
    }
    try {
      const known = await node.peerStore.get(peerIdFromString(peerId));
      known.addresses.forEach((a) => found.add(a.multiaddr.toString()));
    } catch {
      /* unknown peer */
    }
    return [...found];
  };
}

/** Run one step with its own time limit. A dialer that ignores the signal still cannot hang the chain. */
async function runStage(dial: Dialer, target: DialTarget, ms: number): Promise<Connection> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`timed out after ${ms} ms`));
    }, ms);
  });
  try {
    return await Promise.race([dial(target, controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Connect to a peer by DID and open `protocol` (default the B2B protocol). Returns the stream and
 * which step got through, or null after emitting `NATTraversalFailed`.
 */
export async function connect(node: HubNode, peerDID: string, config: P2PCoreConfig, ctx: ConnectContext): Promise<NatConnection | null> {
  const fail = (reason: string): null => {
    ctx.bus.emit("NATTraversalFailed", { toHub: peerDID, reason });
    return null;
  };

  let peerId: string;
  try {
    peerId = peerIdFromDid(peerDID);
  } catch {
    return fail("invalid DID: cannot derive a peer id");
  }

  let endpoints: string[] = [];
  try {
    endpoints = await (ctx.resolve ?? defaultResolver(node, config, ctx.onRecord))(peerDID, peerId);
  } catch {
    /* no endpoints known: the relay step needs only the peer id */
  }

  const target: DialTarget = { peerId, endpoints };
  const dialers = ctx.dialers ?? defaultDialers(node, config);
  const limits: Record<NatStage, number> = { stun: config.natTimeouts.stunMs, turn: config.natTimeouts.turnMs, seednode: config.natTimeouts.seednodeMs };
  const protocol = ctx.protocol ?? SAPPS_B2B_PROTOCOL;
  const why: string[] = [];

  for (const stage of NAT_STAGES) {
    try {
      const connection = await runStage(dialers[stage], target, limits[stage]);
      // Trust the peer the Noise handshake proved, not the address that was dialed.
      if (connection.remotePeer?.toString() !== peerId) {
        connection.close().catch(() => {});
        throw new WrongPeer(peerId);
      }
      // A relayed connection is "limited": a protocol only runs on it when asked to.
      const stream = await connection.newStream(protocol, { signal: AbortSignal.timeout(limits[stage]), runOnLimitedConnection: true });
      return { stream, via: stage };
    } catch (error) {
      why.push(`${stage}: ${error instanceof Error ? error.message : "failed"}`);
    }
  }
  return fail(why.join("; "));
}
