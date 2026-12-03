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
import { publicKeyFromRaw } from "@libp2p/crypto/keys";
import { generateKeyPair } from "@libp2p/crypto/keys";
import type { Ed25519PrivateKey, PrivateKey } from "@libp2p/interface";
import { parseP2PConfig, type P2PCoreConfig } from "../config.js";
import type { Signer } from "../identity/did.js";
import type { EventBus } from "../messaging/bus.js";

export type HubNode = Libp2p<any>;

/**
 * Make a libp2p identity from a hub Signer (for example the keystore handle). The private key is
 * never copied: libp2p calls `sign`, and reading `raw` is an error. The PeerId is derived from
 * the same Ed25519 public key as the hub's did:key.
 */
export function libp2pKeyFromSigner(signer: Signer): Ed25519PrivateKey {
  const publicKey = publicKeyFromRaw(signer.publicKey) as Ed25519PrivateKey["publicKey"];
  const key = {
    type: "Ed25519" as const,
    publicKey,
    sign: (data: Uint8Array | { subarray(): Uint8Array }) => signer.sign(data instanceof Uint8Array ? data : data.subarray()),
    equals: (other?: PrivateKey) => other !== undefined && other.type === "Ed25519" && publicKey.equals(other.publicKey),
    get raw(): Uint8Array {
      throw new Error("the private key is held by the keystore and cannot be read");
    },
  };
  return key as unknown as Ed25519PrivateKey;
}

export type CreateNodeOptions = {
  /** The node's identity. Without it, a fresh random key is made (tests, throwaway nodes). */
  identity?: Signer;
};

/** Build a libp2p node from config. It is not listening until `startNode`. */
export async function createNode(config: P2PCoreConfig, options: CreateNodeOptions = {}): Promise<HubNode> {
  const cfg = parseP2PConfig(config);
  const privateKey = options.identity ? libp2pKeyFromSigner(options.identity) : await generateKeyPair("Ed25519");

  return createLibp2p({
    privateKey,
    start: false,
    addresses: { listen: cfg.listenAddrs },
    transports: [
      tcp(),
      circuitRelayTransport(), // WebRTC needs it: relayed dials are how two NATed hubs find each other first
      webSockets(),
      webRTC({ rtcConfiguration: { iceServers: cfg.iceServers } }),
    ],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    peerDiscovery: cfg.bootstrapPeers.length > 0 ? [bootstrap({ list: cfg.bootstrapPeers })] : [],
    services: {
      identify: identify(),
      ping: ping(),
      dht: kadDHT({
        clientMode: cfg.dhtMode === "client",
        peerInfoMapper: passthroughMapper,
      }),
    },
  }) as Promise<HubNode>;
}

/** Start listening and announce `NodeReady`. Calling it on a running node does nothing. */
export async function startNode(node: HubNode, bus: EventBus): Promise<void> {
  if (node.status === "started") return;
  await node.start();
  bus.emit("NodeReady", { mode: "online" });
}

/** Close every connection and stream, then stop. Calling it on a stopped node does nothing. */
export async function stopNode(node: HubNode): Promise<void> {
  if (node.status === "stopped") return;
  await node.stop();
}
