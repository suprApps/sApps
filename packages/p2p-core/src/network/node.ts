/**
 * libp2p node lifecycle: TASK-P2P-010.
 *
 * Transports: TCP, WebSockets, WebRTC. Encryption: Noise. Muxer: Yamux.
 * Services: Kademlia DHT (mode from config) and Identify.
 * Everything configurable comes from P2PCoreConfig; this file holds no peer lists or ICE servers.
 */
import { createLibp2p, type Libp2p } from "libp2p";
import { tcp } from "@libp2p/tcp";
import { webSockets } from "@libp2p/websockets";
import { webRTC } from "@libp2p/webrtc";
import { circuitRelayTransport } from "@libp2p/circuit-relay-v2";
import { noise } from "@libp2p/noise";
import { yamux } from "@libp2p/yamux";
import { identify } from "@libp2p/identify";
import { ping } from "@libp2p/ping";
import { kadDHT, passthroughMapper } from "@libp2p/kad-dht";
import { bootstrap } from "@libp2p/bootstrap";
import { generateKeyPair } from "@libp2p/crypto/keys";
import type { PeerId } from "@libp2p/interface";
import { parseP2PConfig, type P2PCoreConfig } from "../config.js";
import type { Signer } from "../identity/did.js";
import { libp2pKeyFromSigner } from "./libp2pKey.js";
export { libp2pKeyFromSigner };
import type { EventBus } from "../messaging/bus.js";
import { multiaddr } from "@multiformats/multiaddr";
import type Database from "better-sqlite3";
import { peerRecordSelectors, peerRecordValidators } from "./discovery.js";
import { getRecent } from "./peerCache.js";
import { installIceCandidateHold } from "./iceHold.js";
import { circuitListenAddr, keepRelayReservations, webrtcCircuitListenAddr, parseRelayLimits, relayServerService, type RelayLimitsInput } from "./relay.js";
import { parseNodeLimits, type NodeLimitsInput } from "./limits.js";

export type HubNode = Libp2p<Record<string, unknown>>;

/** Each node remembers the config it was built from, so startNode needs no second copy. */
const settings = new WeakMap<object, P2PCoreConfig>();

/**
 * sApps hubs speak their own DHT protocol, not the public IPFS one, so a hub never joins
 * (or gets queried by) the public IPFS network.
 */
export const SAPPS_DHT_PROTOCOL = "/sapps/kad/1.0.0";

export type CreateNodeOptions = {
  /** The node's identity. Without it, a fresh random key is made (tests, throwaway nodes). */
  identity?: Signer;
  /** Run a circuit relay server (a Seednode does). Unset fields take the safe defaults in relay.ts. */
  relayServer?: RelayLimitsInput;
  /** Reserve a slot on each of `config.seednodeEndpoints`, so clients can reach this node through them. */
  reserveOnSeednodes?: boolean;
  /** Connection caps (see limits.ts). Unset fields take the safe defaults. Stream and rate caps are applied by each protocol handler. */
  limits?: NodeLimitsInput;
  /** PEM certificate and key for the secure WebSocket listener (a /tls/ws listen address). Without it such an address cannot be served. */
  tls?: { cert: string | Buffer; key: string | Buffer };
};

/** Build a libp2p node from config. It is not listening until `startNode`. */
export async function createNode(config: P2PCoreConfig, options: CreateNodeOptions = {}): Promise<HubNode> {
  const cfg = parseP2PConfig(config);
  const privateKey = options.identity ? libp2pKeyFromSigner(options.identity) : await generateKeyPair("Ed25519");

  // A browser forced to TURN needs this node's srflx/relay candidates together with its host ones (see iceHold.ts).
  if (cfg.iceServers.length > 0) await installIceCandidateHold();

  const limits = parseNodeLimits(options.limits);
  let created: HubNode | null = null;

  const node = await createLibp2p({
    privateKey,
    connectionManager: {
      maxConnections: limits.maxConnections,
      maxIncomingPendingConnections: limits.maxIncomingPendingConnections,
      inboundConnectionThreshold: limits.inboundConnectionThreshold,
    },
    connectionGater: {
      // One peer may not fill the connection table: its extra inbound connections are closed.
      denyInboundUpgradedConnection: (peerId) => (created?.getConnections(peerId).length ?? 0) >= limits.maxConnectionsPerPeer,
    },
    start: false,
    addresses: {
      listen: [...cfg.listenAddrs, ...(options.reserveOnSeednodes ? cfg.seednodeEndpoints.flatMap((e) => [circuitListenAddr(e), webrtcCircuitListenAddr(e)]) : [])],
    },
    transports: [
      tcp(),
      circuitRelayTransport(), // WebRTC needs it: relayed dials are how two NATed hubs find each other first
      webSockets(options.tls ? { https: { cert: options.tls.cert, key: options.tls.key } } : {}),
      webRTC({ rtcConfiguration: { iceServers: cfg.iceServers, ...(cfg.iceTransportPolicy ? { iceTransportPolicy: cfg.iceTransportPolicy } : {}) } }),
    ],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    peerDiscovery: cfg.bootstrapPeers.length > 0 ? [bootstrap({ list: cfg.bootstrapPeers })] : [],
    services: {
      ...(options.relayServer ? { relay: relayServerService(parseRelayLimits(options.relayServer)) } : {}),
      identify: identify(),
      ping: ping(),
      dht: kadDHT({
        protocol: SAPPS_DHT_PROTOCOL,
        clientMode: cfg.dhtMode === "client",
        validators: peerRecordValidators,
        selectors: peerRecordSelectors,
        peerInfoMapper: passthroughMapper,
      }),
    },
  }) as HubNode;
  created = node;
  settings.set(node, cfg);
  if (options.reserveOnSeednodes && cfg.seednodeEndpoints.length > 0) reserving.set(node, cfg.seednodeEndpoints);
  return node;
}

export type StartOptions = {
  /** Open peer cache database (see peerCache.ts). Without one, island mode has no fallback peers to try. */
  peerCache?: Database.Database;
  now?: number;
  /** How often a node with `reserveOnSeednodes` checks it still holds its Seednode slots (relay.ts keepRelayReservations). Default 15 s. */
  relayCheckMs?: number;
};

/** Dial all addresses at once. True if at least one connects within the timeout. A bad address counts as a failed dial. */
async function dialAny(node: HubNode, addrs: readonly string[], timeoutMs: number): Promise<boolean> {
  if (addrs.length === 0) return false;
  const signal = AbortSignal.timeout(timeoutMs);
  const attempts = addrs.map(async (a) => {
    await node.dial(multiaddr(a), { signal });
  });
  return Promise.any(attempts).then(() => true, () => false);
}

/**
 * Start listening, then find the network and announce `NodeReady`.
 *  1. Dial the configured bootstrap peers, waiting up to `bootstrapTimeoutMs`. Reached: mode `online`.
 *  2. Otherwise dial peers from the peer cache seen within `peerCacheTTLHours`. Any one reached: `online`.
 *  3. Otherwise `island`: the node keeps running with no peers and local work is never held up.
 * A failure to reach peers never makes this throw. Calling it on a running node does nothing.
 */
export async function startNode(node: HubNode, bus: EventBus, opts: StartOptions = {}): Promise<void> {
  if (node.status === "started") return;
  const cfg = settings.get(node);
  await node.start();

  let online = false;
  if (cfg) {
    online = await dialAny(node, cfg.bootstrapPeers, cfg.bootstrapTimeoutMs);

    if (!online && opts.peerCache) {
      const cached = getRecent(opts.peerCache, cfg.peerCacheTTLHours, opts.now ?? Date.now());
      for (const entry of cached) {
        if ((node.status as string) !== "started") break;
        if (await dialAny(node, [entry.multiaddr], cfg.bootstrapTimeoutMs)) {
          online = true;
          break;
        }
      }
    }
  }
  bus.emit("NodeReady", { mode: online ? "online" : "island" });
  if (cfg) {
    const stopReconnect = watchReconnect(node, bus, cfg, opts, online);
    const seeds = reserving.get(node);
    const stopKeeper = seeds ? keepRelayReservations(node, seeds, { checkMs: opts.relayCheckMs }) : () => {};
    watchers.set(node, () => {
      stopReconnect();
      stopKeeper();
    });
  }
}

/** Stops each node's reconnect watcher and relay keeper. */
const watchers = new WeakMap<object, () => void>();
/** Seednode endpoints a node created with `reserveOnSeednodes` keeps a slot on. */
const reserving = new WeakMap<object, readonly string[]>();

const peerIdOfAddr = (addr: string): string | null => {
  try {
    return multiaddr(addr).getComponents().find((c) => c.name === "p2p")?.value ?? null;
  } catch {
    return null;
  }
};

/**
 * REQ-P2P-011 / 013: tell the rest of the Hub when the network comes and goes.
 *
 * "Known peers" are the configured bootstrap peers plus the peer cache. The node is online while it is
 * connected to at least one of them, and in island mode otherwise.
 *  - Connect to a known peer while in island mode: emit `PeerReconnected` (the drain loop then sends
 *    the queued messages, oldest first). Not emitted at startup, and not when already online.
 *  - Lose the last known peer: emit `PeerDisconnected` and go back to island mode.
 *  - While in island mode, dial the known peers again every `reconnectIntervalMs`.
 * It never blocks or throws into local Hub work.
 */
function watchReconnect(node: HubNode, bus: EventBus, cfg: P2PCoreConfig, opts: StartOptions, startedOnline: boolean): () => void {
  let online = startedOnline;
  let dialing = false;

  const knownAddrs = (): string[] => {
    const cached = opts.peerCache ? getRecent(opts.peerCache, cfg.peerCacheTTLHours, Date.now()).map((e) => e.multiaddr) : [];
    return [...new Set([...cfg.bootstrapPeers, ...cached])];
  };
  const knownIds = () => new Set(knownAddrs().map(peerIdOfAddr).filter((id): id is string => id !== null));
  const connectedToKnown = () => {
    const ids = knownIds();
    return node.getConnections().some((c) => ids.has(c.remotePeer.toString()));
  };

  const onConnect = (event: CustomEvent<PeerId>) => {
    const id = event.detail.toString();
    if (online || !knownIds().has(id)) return;
    online = true;
    bus.emit("PeerReconnected", { peerId: id });
  };
  const onDisconnect = (event: CustomEvent<PeerId>) => {
    const id = event.detail.toString();
    if (!knownIds().has(id)) return;
    bus.emit("PeerDisconnected", { peerId: id });
    if (online && !connectedToKnown()) online = false;
  };
  node.addEventListener("peer:connect", onConnect);
  node.addEventListener("peer:disconnect", onDisconnect);

  const timer = setInterval(() => {
    if (online || dialing || (node.status as string) !== "started") return;
    dialing = true;
    // Each address is dialed on its own: one dead address must not hide a live one.
    Promise.allSettled(knownAddrs().map((a) => dialAny(node, [a], cfg.bootstrapTimeoutMs))).finally(() => {
      dialing = false;
    });
  }, cfg.reconnectIntervalMs);
  timer.unref();

  return () => {
    clearInterval(timer);
    node.removeEventListener("peer:connect", onConnect);
    node.removeEventListener("peer:disconnect", onDisconnect);
  };
}

/** Close every connection and stream, then stop. Calling it on a stopped node does nothing. */
export async function stopNode(node: HubNode): Promise<void> {
  watchers.get(node)?.();
  watchers.delete(node);
  if (node.status === "stopped") return;
  await node.stop();
}
