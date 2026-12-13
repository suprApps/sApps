/**
 * P2P Core configuration. Every value is injected at runtime (config file or env).
 * Nothing here has a default: a missing value is a startup error, not a silent guess.
 */
import { z } from "zod";

const IceServerSchema = z.strictObject({
  urls: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  username: z.string().optional(),
  credential: z.string().optional(),
});

export const P2PCoreConfigSchema = z.strictObject({
  /** Addresses this node listens on, e.g. "/ip4/0.0.0.0/tcp/4001". Use port 0 for an ephemeral port. */
  listenAddrs: z.array(z.string().min(1)),
  /** libp2p multiaddrs of bootstrap peers, loaded from a config file. May be empty (island mode). */
  bootstrapPeers: z.array(z.string().min(1)),
  /** STUN and TURN servers for WebRTC. Never hardcoded. */
  iceServers: z.array(IceServerSchema),
  /** Seednode relay multiaddrs. */
  seednodeEndpoints: z.array(z.string().min(1)),
  /** WebRTC candidate policy. "relay" uses TURN only (a test of the TURN path). Default (unset): "all". */
  iceTransportPolicy: z.enum(["all", "relay"]).optional(),
  dhtMode: z.enum(["client", "server"]),
  /** How long startNode waits for a bootstrap peer (then for each cached peer) before giving up on it. */
  bootstrapTimeoutMs: z.number().int().positive(),
  /** While in island mode, how often to try the bootstrap and cached peers again. */
  reconnectIntervalMs: z.number().int().positive(),
  /** How long a DHT announce or lookup may take. */
  dhtQueryTimeoutMs: z.number().int().positive(),
  /** How long each step of the connect fallback chain (direct/STUN, then TURN, then Seednode relay) may take. */
  natTimeouts: z.strictObject({
    stunMs: z.number().int().positive(),
    turnMs: z.number().int().positive(),
    seednodeMs: z.number().int().positive(),
  }),
  peerCacheTTLHours: z.number().positive(),
  outboundRetry: z.strictObject({
    initialDelayMs: z.number().int().positive(),
    maxDelayMs: z.number().int().positive(),
    maxAttempts: z.number().int().positive(),
  }).refine((r) => r.maxDelayMs >= r.initialDelayMs, { message: "maxDelayMs must be at least initialDelayMs" }),
});

export type P2PCoreConfig = z.infer<typeof P2PCoreConfigSchema>;

export class InvalidP2PConfig extends Error {
  constructor(detail: string) {
    super(`InvalidP2PConfig: ${detail}`);
    this.name = "InvalidP2PConfig";
  }
}

/** Parse and check a config object. Throws InvalidP2PConfig with the first problems found. */
export function parseP2PConfig(input: unknown): P2PCoreConfig {
  const r = P2PCoreConfigSchema.safeParse(input);
  if (!r.success) {
    throw new InvalidP2PConfig(r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  }
  return r.data;
}
