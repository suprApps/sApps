/**
 * createP2PCore: the one way to assemble the P2P layer (TASK-P2P-040).
 *
 *   const core = await createP2PCore({ signer, db, network })   // or { signer, db, transport }
 *   startB2BRouter(core.bus, ...)                                // wire inbound handlers
 *   const mode = await core.start()                              // listen, find peers
 *   ...
 *   await core.stop()
 *
 * What it builds:
 *   - the event bus (or uses the one given);
 *   - the outbound queue, the replay guard and, with a network, the peer cache, all in `db`;
 *   - with `network`: a libp2p node whose identity is the Hub key (the private key is never read),
 *     the libp2p transport, and on `start()` the B2B stream handler;
 *     with `transport`: no node; messages go through the given function;
 *   - optional Helia block storage (`storage`);
 *   - the send subscriber (B2BSendRequested on the bus) and the reconnect drain loop.
 *
 * Nothing listens until `start()`, so inbound handlers can be wired first. `start()` reports
 * `online`, `island` (no peer reached; the Hub keeps working and messages queue), or `null` for a
 * custom transport. `stop()` is safe to call twice and stops everything this made.
 */
import type Database from "better-sqlite3";
import type { Helia } from "helia";
import { isDidKey, publicKeyToDID, type Signer } from "./identity/did.js";
import { createEventBus, type EventBus } from "./messaging/bus.js";
import { initOutboundQueue } from "./messaging/outboundQueue.js";
import { SqliteReplayGuard } from "./messaging/replayGuard.js";
import { drainNow, receiveEnvelope, send, startDrainLoop, startSendSubscriber, type DispatchContext, type TransportFn } from "./messaging/dispatch.js";
import type { B2BTransaction } from "@sapps/shared-schemas";
import type { P2PCoreConfig } from "./config.js";
import { waitForRelayReservation } from "./network/relay.js";
import { createNode, startNode, stopNode, type HubNode } from "./network/node.js";
import { initPeerCache } from "./network/peerCache.js";
import { initHubDirectory } from "./network/hubDirectory.js";
import { registerStatusHandler } from "./network/status.js";
import { AuthSessions, registerAuthHandler } from "./network/clientAuth.js";
import { registerControlHandler, type AuditSink, type LifecycleExecutor } from "./network/control.js";
import { createLibp2pTransport, registerB2BHandler } from "./network/b2bTransport.js";
import { closeHelia, initHelia, type StorageEnv } from "./storage/helia.js";
import { initBlockClasses, type ClassifiedStore } from "./storage/blockPolicy.js";
import { fetchBlock, registerBlockHandler, BlockUnavailable, type BlockSource } from "./network/blockExchange.js";
import type { CID } from "multiformats/cid";

export type P2PCoreOptions = {
  /** Signs for the Hub: pass the keystore handle. */
  signer: Signer;
  /** Open SQLite database for the outbound queue, replay records and peer cache. Not closed by `stop()`. */
  db: Database.Database;
  /** libp2p settings. Give this or `transport`, not both. */
  network?: P2PCoreConfig;
  /**
   * Reserve a slot on each of `network.seednodeEndpoints` and advertise the `/p2p-circuit` address, so clients reach this
   * node through a Seednode. `start()` waits up to `natTimeouts.seednodeMs` for the first slot; if none comes it emits
   * `BusError` (event `relay-reservation`) and goes on: the node still works, only the relayed path is missing.
   */
  reserveOnSeednodes?: boolean;
  /** Custom delivery for a Hub without a libp2p node (tests, other transports). */
  transport?: TransportFn;
  /** How old a received message may be (ms). Default: the replay guard's default (7 days). */
  replayWindowMs?: number;
  /** Open Helia block storage. Default: none. */
  storage?: { env: StorageEnv; basePath: string };
  bus?: EventBus;
  /** Outbound retry policy. Default: `network.outboundRetry`, else the queue's own (5 tries, 2^n seconds). */
  outboundRetry?: P2PCoreConfig["outboundRetry"];
  /**
   * Serve the signed health report (`/sapps/status/1.0.0`) from `start()` on. Needs `network`. Only the DIDs
   * in `allow` get a report; empty means nobody. Each entry must be a did:key. `mode` and `queue` are
   * read on every request. Stopped by `stop()`.
   */
  status?: {
    allow: readonly string[];
    role: "hub" | "seednode";
    version: string;
    mode: () => "online" | "island";
    queue?: () => number | null;
  };
  /**
   * Let client devices sign in with their DID (/sapps/auth/1.0.0) from start() on. Needs 
etwork. Only the
   * DIDs in llow get in; empty means nobody. Each entry must be a did:key. Tokens are in core.authSessions.
   */
  auth?: { allow: readonly string[] };
  /**
   * Take signed start/stop/restart commands (/sapps/control/1.0.0) from start() on. Needs `network`. Only the DIDs
   * in `allow` may command; empty means nobody. `services` is the fixed list of names a command may name.
   * `executor` does the work and `audit` gets one row per request.
   */
  control?: { allow: readonly string[]; services: readonly string[]; executor: LifecycleExecutor; audit: AuditSink };
};

export type P2PCore = {
  /** The Hub's did:key, from the signer's public key. */
  readonly did: string;
  readonly bus: EventBus;
  /** The libp2p node, or null with a custom transport. */
  readonly node: HubNode | null;
  /** Helia block storage, or null when `storage` was not given. */
  readonly helia: Helia | null;
  /**
   * Blocks with a visibility class (P2P-021), or null without storage. With a libp2p node, other Hubs
   * can read them over `/sapps/block/1.0.0`, through the block policy only; `fetch` asks another Hub.
   */
  readonly blocks: {
    store: ClassifiedStore;
    fetch(source: BlockSource, cid: CID, signal: AbortSignal): Promise<Uint8Array>;
  } | null;
  readonly dispatch: {
    /** Validate, sign and send now; queued for retry if delivery fails. */
    send(toHubDid: string, message: B2BTransaction): ReturnType<typeof send>;
    /** Verify an inbound wire string and put it on the bus. Throws if it is rejected. */
    receive(envelopeJson: string): B2BTransaction;
    /** Try everything waiting in the outbound queue now. */
    drainNow(): ReturnType<typeof drainNow>;
  };
  /** How the node found the network at start: online, island, or null (custom transport or not started). */
  readonly networkMode: "online" | "island" | null;
  /** Tokens handed out by sign-in, or null without uth. A later signed-command check asks here. */
  readonly authSessions: AuthSessions | null;
  start(): Promise<"online" | "island" | null>;
  stop(): Promise<void>;
};

export class InvalidP2PCoreOptions extends Error {
  constructor(detail: string) {
    super(`InvalidP2PCoreOptions: ${detail}`);
    this.name = "InvalidP2PCoreOptions";
  }
}

export async function createP2PCore(options: P2PCoreOptions): Promise<P2PCore> {
  if ((options.network === undefined) === (options.transport === undefined)) {
    throw new InvalidP2PCoreOptions("give exactly one of `network` or `transport`");
  }
  if (typeof options.signer?.sign !== "function" || !(options.signer.publicKey instanceof Uint8Array)) {
    throw new InvalidP2PCoreOptions("signer needs publicKey and sign()");
  }
  if (options.status) {
    if (!options.network) throw new InvalidP2PCoreOptions("`status` needs `network`");
    if (!Array.isArray(options.status.allow) || !options.status.allow.every(isDidKey)) throw new InvalidP2PCoreOptions("status.allow must be a list of did:key DIDs");
    if (typeof options.status.mode !== "function") throw new InvalidP2PCoreOptions("status.mode must be a function");
  }
  if (options.auth) {
    if (!options.network) throw new InvalidP2PCoreOptions("`auth` needs `network`");
    if (!Array.isArray(options.auth.allow) || !options.auth.allow.every(isDidKey)) throw new InvalidP2PCoreOptions("auth.allow must be a list of did:key DIDs");
  }
  if (options.control) {
    if (!options.network) throw new InvalidP2PCoreOptions("`control` needs `network`");
    if (!Array.isArray(options.control.allow) || !options.control.allow.every(isDidKey)) throw new InvalidP2PCoreOptions("control.allow must be a list of did:key DIDs");
    if (typeof options.control.executor?.restart !== "function" || typeof options.control.audit?.append !== "function") throw new InvalidP2PCoreOptions("control needs an executor and an audit sink");
  }
  const { signer, db } = options;
  const did = publicKeyToDID(signer.publicKey);
  const bus = options.bus ?? createEventBus();

  initOutboundQueue(db);
  initHubDirectory(db); // read by hubNameFor even when there is no network node
  let node: HubNode | null = null;
  let helia: Helia | null = null;
  try {
    if (options.network) {
      initPeerCache(db);
      node = await createNode(options.network, { identity: signer, reserveOnSeednodes: options.reserveOnSeednodes === true });
    }
    if (options.storage) helia = await initHelia(options.storage.env, options.storage.basePath);
  } catch (error) {
    if (helia) await closeHelia(helia).catch(() => {});
    if (node) await stopNode(node).catch(() => {});
    throw error;
  }

  const transport: TransportFn = node && options.network
    ? createLibp2pTransport(node, options.network, bus, { peerCache: db })
    : options.transport!;
  const outboundRetry = options.outboundRetry ?? options.network?.outboundRetry;
  const ctx: DispatchContext = {
    signer, db, bus, transport,
    ...(outboundRetry ? { outboundRetry } : {}),
    // Stored in `db`, so a replay is still refused after a restart.
    replayGuard: new SqliteReplayGuard(db, options.replayWindowMs !== undefined ? { maxAgeMs: options.replayWindowMs } : {}),
  };
  const stopSend = startSendSubscriber(ctx);
  const stopDrain = startDrainLoop(ctx);

  let networkMode: "online" | "island" | null = null;
  let stopHandler: (() => Promise<void>) | null = null;
  let stopBlockHandler: (() => Promise<void>) | null = null;
  let stopStatusHandler: (() => Promise<void>) | null = null;
  let stopAuthHandler: (() => Promise<void>) | null = null;
  let stopControlHandler: (() => Promise<void>) | null = null;
  const authSessions = options.auth ? new AuthSessions() : null;
  let started = false;
  let stopped = false;

  let store: ClassifiedStore | null = null;
  if (helia) {
    initBlockClasses(db);
    store = { helia, db };
  }

  const core: P2PCore = {
    did,
    bus,
    node,
    helia,
    blocks: store && {
      store,
      fetch: (source, cid, signal) => {
        if (!node) return Promise.reject(new BlockUnavailable("this Hub has no network node"));
        return fetchBlock(node, source, cid, signal);
      },
    },
    dispatch: {
      send: (toHubDid, message) => send(toHubDid, message, ctx),
      receive: (envelopeJson) => receiveEnvelope(envelopeJson, { bus, hubDid: did, replayGuard: ctx.replayGuard }),
      drainNow: () => drainNow(ctx),
    },
    authSessions,
    get networkMode() {
      return networkMode;
    },

    async start() {
      if (stopped) throw new InvalidP2PCoreOptions("this core was stopped");
      if (started) return networkMode;
      started = true;
      if (!node || !options.network) return null;
      stopHandler = await registerB2BHandler(node, { bus, hubDid: did, replayGuard: ctx.replayGuard! });
      if (store) stopBlockHandler = await registerBlockHandler(node, store, { onError: (error) => bus.emit("BusError", { event: "block-serve", error }) });
      if (options.status) {
        const s = options.status;
        const allow = [...s.allow];
        stopStatusHandler = await registerStatusHandler(node, signer, {
          role: s.role, version: s.version, allow: () => allow,
          info: () => ({ mode: s.mode(), queue: s.queue?.() ?? null }),
          onError: (error) => bus.emit("BusError", { event: "status", error }),
        });
      }
      if (options.auth && authSessions) {
        const allow = [...options.auth.allow];
        stopAuthHandler = await registerAuthHandler(node, signer, {
          allow: () => allow, sessions: authSessions, claims: ctx.replayGuard!,
          onError: (error) => bus.emit("BusError", { event: "auth", error }),
        });
      }
      if (options.control) {
        const c = options.control;
        const allow = [...c.allow];
        stopControlHandler = await registerControlHandler(node, signer, {
          allow: () => allow, services: c.services, executor: c.executor, audit: c.audit, claims: ctx.replayGuard!,
          onError: (error) => bus.emit("BusError", { event: "control", error }),
        });
      }
      const onReady = (e: { mode: "online" | "island" }) => { networkMode = e.mode; };
      bus.once("NodeReady", onReady);
      await startNode(node, bus, { peerCache: db });
      if (options.reserveOnSeednodes && options.network.seednodeEndpoints.length > 0) {
        await waitForRelayReservation(node, options.network.natTimeouts.seednodeMs).catch((error) => bus.emit("BusError", { event: "relay-reservation", error }));
      }
      // Whatever queued while the node was down: try it now if a peer was reached.
      if (networkMode === "online") void drainNow(ctx).catch((error) => bus.emit("BusError", { event: "startup-drain", error }));
      return networkMode;
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      stopSend();
      stopDrain();
      try { await stopHandler?.(); } catch { /* the node is stopping anyway */ }
      try { await stopAuthHandler?.(); } catch { /* the node is stopping anyway */ }
      try { await stopControlHandler?.(); } catch { /* the node is stopping anyway */ }
      try { await stopStatusHandler?.(); } catch { /* the node is stopping anyway */ }
      try { await stopBlockHandler?.(); } catch { /* the node is stopping anyway */ }
      try { if (node) await stopNode(node); } catch { /* nothing more to do */ }
      try { if (helia) await closeHelia(helia); } catch { /* nothing more to do */ }
    },
  };
  return core;
}
