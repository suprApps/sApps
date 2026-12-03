/**
 * Presence: a Hub announces itself on the DHT and remembers the Hubs it meets.
 *
 *  - announce: sign a HubPeerRecord (public fields only, see discovery.ts) and publish it. Done once the
 *    node is online, again after every reconnect, and again every `intervalMs` so the record stays fresh.
 *  - remember: for each Hub the node is connected to, look its record up on the DHT and keep the verified
 *    endpoints in the peer cache. That cache is what island mode dials when the bootstrap peers are down.
 *
 * Nothing here blocks or fails local Hub work. A node with no peers reports `{ reached: false }` and
 * tries again on the next tick; a lookup that fails is skipped.
 */
import type Database from "better-sqlite3";
import type { ErpModule, Vertical } from "@sapps/shared-schemas";
import type { P2PCoreConfig } from "../config.js";
import { publicKeyToDID, type Signer } from "../identity/did.js";
import type { EventBus } from "../messaging/bus.js";
import { requesterFromPeerId } from "../storage/blockPolicy.js";
import { announcePeer, findPeer, signHubPeerRecord, type HubPeerRecord } from "./discovery.js";
import type { HubNode } from "./node.js";
import { upsertPeer } from "./peerCache.js";

/** What a Hub says about itself in public. Nothing private belongs here. */
export type HubProfile = {
  /** Stable UUID. */
  hubId: string;
  vertical: Vertical;
  name: string;
  capabilities: ErpModule[];
  status: "active" | "suspended";
  /**
   * Addresses other Hubs should dial, as libp2p multiaddrs. Default: every address the node listens on.
   * Set this to the addresses you want the world to see (a public IP or DNS name, not a LAN address).
   */
  publicEndpoints?: string[];
};

export type PresenceOptions = {
  node: HubNode;
  bus: EventBus;
  signer: Signer;
  /**
   * What to say about the Hub. A function is asked again for every announcement, so a change (a
   * suspension) shows up on the next one. Returning null means "do not announce": if the Hub was
   * announced before, one last record with status `suspended` goes out so peers stop trusting the old one.
   * A function that throws is reported on the bus and that round is skipped.
   */
  profile: HubProfile | (() => HubProfile | null);
  config: P2PCoreConfig;
  /** Where verified peer records are remembered. Without it nothing is cached. */
  peerCache?: Database.Database;
  /** How often to announce again and refresh the cache. */
  intervalMs: number;
  /**
   * A peer that has just connected may not be in the DHT routing table yet, so a first announcement can find
   * nobody to publish to. Presence then tries again this many times, `retryDelayMs` apart, before waiting for
   * the next tick. Defaults: 4 retries, 500 ms.
   */
  retries?: number;
  retryDelayMs?: number;
  /** Test hook. */
  now?: () => number;
};

export type Presence = {
  /** Sign and publish the record now. `reached: false` means there was nobody to publish to. */
  announceNow(): Promise<{ reached: boolean }>;
  /** Look up every connected Hub and cache the ones that have a valid record. Returns how many were cached. */
  refreshNow(): Promise<number>;
  /** Announce, then refresh the cache: what runs on every tick and every reconnect. Does nothing while the node has no peers. */
  run(): Promise<void>;
  stop(): void;
};

export function startPresence(options: PresenceOptions): Presence {
  const { node, bus, signer, profile, config, peerCache } = options;
  const now = options.now ?? Date.now;
  const did = publicKeyToDID(signer.publicKey);
  const retries = options.retries ?? 4;
  const retryDelayMs = options.retryDelayMs ?? 500;
  let stopped = false;
  let last = 0;

  const report = (error: unknown) => bus.emit("BusError", { event: "presence", error });

  let lastProfile: HubProfile | null = null;
  let retired = false;

  // True when the last announceNow had nothing to say (no profile, or an error): retrying would not help.
  let skipped = false;

  async function announceNow(): Promise<{ reached: boolean }> {
    skipped = true;
    if (stopped || (node.status as string) !== "started") return { reached: false };

    let current: HubProfile | null;
    try {
      current = typeof profile === "function" ? profile() : profile;
    } catch (error) {
      report(error);
      return { reached: false };
    }
    let say: HubProfile;
    if (current) {
      lastProfile = current;
      retired = false;
      say = current;
    } else if (lastProfile && !retired) {
      say = { ...lastProfile, status: "suspended" }; // the Hub is no longer to be announced: withdraw it once
    } else {
      return { reached: false };
    }
    skipped = false;

    // Each record is newer than the last, so the DHT's "newest wins" rule always picks this one.
    last = Math.max(now(), last + 1);
    const record = signHubPeerRecord(
      {
        hubId: say.hubId,
        did,
        vertical: say.vertical,
        name: say.name,
        publicEndpoints: say.publicEndpoints ?? node.getMultiaddrs().map((a) => a.toString()),
        capabilities: say.capabilities,
        status: say.status,
        publishedAt: new Date(last).toISOString(),
      },
      signer
    );
    const result = await announcePeer(node, record, { timeoutMs: config.dhtQueryTimeoutMs });
    if (!current && result.reached) retired = true;
    return result;
  }

  async function refreshNow(): Promise<number> {
    if (stopped || !peerCache) return 0;
    const seen = new Set<string>();
    let cached = 0;
    for (const connection of node.getConnections()) {
      const peer = requesterFromPeerId(connection.remotePeer);
      if (!peer || peer.did === did || seen.has(peer.did)) continue;
      seen.add(peer.did);
      try {
        const record = await findPeer(node, peer.did, { timeoutMs: config.dhtQueryTimeoutMs });
        if (record && record.did === peer.did) {
          upsertPeer(peerCache, record, { ttlHours: config.peerCacheTTLHours });
          cached++;
        }
      } catch (error) {
        report(error);
      }
    }
    return cached;
  }

  // One run at a time; a trigger that arrives meanwhile asks for one more run afterwards.
  let running = false;
  let again = false;
  async function cycle(): Promise<void> {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        if (node.getConnections().length === 0) break; // island: nothing to publish to or learn from
        try {
          let reached = (await announceNow()).reached;
          for (let i = 0; !reached && !skipped && i < retries && !stopped && node.getConnections().length > 0; i++) {
            await new Promise((r) => setTimeout(r, retryDelayMs));
            reached = (await announceNow()).reached;
          }
          await refreshNow();
        } catch (error) {
          report(error);
        }
      } while (again && !stopped);
    } finally {
      running = false;
    }
  }

  const onReconnect = () => void cycle();
  bus.on("PeerReconnected", onReconnect);
  // A new peer is someone to publish to and learn from: run then too, instead of waiting for the tick.
  const onPeerConnect = () => void cycle();
  node.addEventListener("peer:connect", onPeerConnect);
  const timer = setInterval(() => void cycle(), options.intervalMs);
  timer.unref();

  return {
    announceNow,
    refreshNow,
    run: cycle,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      bus.off("PeerReconnected", onReconnect);
      node.removeEventListener("peer:connect", onPeerConnect);
    },
  };
}

export type { HubPeerRecord };
