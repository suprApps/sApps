/**
 * The libp2p node a browser client runs. Dial-only: it listens on nothing and holds no Hub data.
 *
 *   browser --ws/wss--> Seednode (circuit relay) --> Hub      (the only way in; the Hub has no public address)
 *   browser <========== WebRTC data channel =========> Hub    (when the upgrade works, via `/p2p-circuit/webrtc`)
 *
 * No TCP, no DHT, no disk. Pure code: the browser bundle test (tests/browserBundle.test.ts) fails if a
 * Node-only module gets in. The Seednode must offer a WebSocket listener the browser can reach: plain
 * `ws://` on localhost for tests; `wss://` with a TLS certificate (or WebTransport) in production,
 * because a page served over https cannot open a `ws://` socket.
 */
import { createLibp2p } from "libp2p";
import { webSockets } from "@libp2p/websockets";
import { webRTC } from "@libp2p/webrtc";
import { circuitRelayTransport } from "@libp2p/circuit-relay-v2";
import { noise } from "@libp2p/noise";
import { yamux } from "@libp2p/yamux";
import { identify } from "@libp2p/identify";
import type { Signer } from "../identity/did.js";
import { libp2pKeyFromSigner } from "./libp2pKey.js";
import type { HubNode } from "./node.js";

export type BrowserNodeOptions = {
  /** The client's identity. Its did:key is the DID the Hub signs this client in as. */
  identity: Signer;
  /** STUN / TURN servers for the WebRTC upgrade. Empty: host candidates only. */
  iceServers?: { urls: string | string[]; username?: string; credential?: string }[];
  /** "relay": WebRTC uses TURN candidates only (tests the TURN path). Default "all". */
  iceTransportPolicy?: "all" | "relay";
  /** Let the page dial private and loopback IPs (the default gater refuses them). Tests only; off by default. */
  allowInsecureLocal?: boolean;
  /**
   * Longest time one dial may take, WebRTC upgrade included. Default 30 s. libp2p's own default caps each address at 6 s,
   * too short for a TURN allocation plus ICE checks on a mobile network.
   */
  dialTimeoutMs?: number;
};

export const DEFAULT_BROWSER_DIAL_TIMEOUT_MS = 30_000;

/** Build and start a browser node. Dial a Hub with `<seednode>/p2p-circuit/p2p/<hub>` or `<seednode>/p2p-circuit/webrtc/p2p/<hub>`. */
export async function createBrowserNode(options: BrowserNodeOptions): Promise<HubNode> {
  const node = await createLibp2p({
    privateKey: libp2pKeyFromSigner(options.identity),
    connectionManager: {
      dialTimeout: options.dialTimeoutMs ?? DEFAULT_BROWSER_DIAL_TIMEOUT_MS,
      addressDialTimeout: options.dialTimeoutMs ?? DEFAULT_BROWSER_DIAL_TIMEOUT_MS,
    },
    transports: [
      circuitRelayTransport(),
      webSockets(),
      webRTC({ rtcConfiguration: { iceServers: options.iceServers ?? [], ...(options.iceTransportPolicy ? { iceTransportPolicy: options.iceTransportPolicy } : {}) } }),
    ],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    ...(options.allowInsecureLocal ? { connectionGater: { denyDialMultiaddr: () => false } } : {}),
    services: { identify: identify() },
  });
  return node as unknown as HubNode;
}
