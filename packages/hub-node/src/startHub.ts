/**
 * Hub startup: the one place where keys, databases, the P2P pipeline and the ERP meet.
 *
 * Order matters:
 *   1. Open the keystore first. A wrong passphrase or a missing key stops startup before
 *      any file is created.
 *   2. Open the databases (ERP migrations run here) and the outbound queue.
 *   3. Start the P2P pipeline: send requests from local modules, queue drain on reconnect.
 *   4. Route received messages into the ERP: P2P (purchase orders) and SupplyChain (custody).
 *
 * The private key never leaves the keystore. The pipeline gets a `Signer` (the keystore
 * handle), and the ERP gets a custody `sign` function built on it.
 */

import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { PublicHubMetadataSchema, VERTICAL_MODULES, type ErpModule, type Vertical } from "@sapps/shared-schemas";
import {
  createKey, createP2PCore, createSeatAckClient, drainNow, hubNameFor, isDidKey, keystoreExists, loadKey, pendingCount, startPresence,
  type SeednodeContact,
  type HubProfile, type Presence, type EventBus, type HubNode, type LifecycleExecutor, type KeystoreHandle, type P2PCore, type P2PCoreConfig, type TransportFn,
} from "@sapps/p2p-core";
import { createErpDb, runMigrations, type ErpDb } from "@sapps/erp-domain/db";
import { createHubDb, runMigrations as runMigrationsTenancy, type HubDb } from "@sapps/hub-tenancy/db";
import {
  failStalePendingPurchases, getHubPublicProfile, onHubStatusChange, startBillingScheduler,
  type BillingScheduler, type PaymentProcessor, type SeednodeAckFn,
} from "@sapps/hub-tenancy";
import {
  createP2PHandler, createSupplyChainHandler, startB2BRouter,
  type B2BCommandBus, type LocalDeps,
} from "@sapps/erp-domain";
import { JsonlAuditSink } from "./controlAudit.js";
import { custodySignerFor, verifyCustodySignature } from "./custodyCrypto.js";
import { createHubAgent, type HubAgent, type HubAgentConfig } from "./agentWiring.js";
import { createErpAgentDomainApi } from "./agentDomainApi.js";
import { buildAgentHubState } from "./agentHubState.js";

const PACKAGE_VERSION: string = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

export class InvalidHubConfig extends Error {
  constructor(detail: string) {
    super(`InvalidHubConfig: ${detail}`);
    this.name = "InvalidHubConfig";
  }
}

/** No key exists for this Hub and `createKeyIfMissing` was not set. */
export class HubKeyMissing extends Error {
  constructor(public readonly hubId: string) {
    super(`HubKeyMissing: no keystore entry for Hub '${hubId}'. Provision one first, or pass createKeyIfMissing.`);
    this.name = "HubKeyMissing";
  }
}

export type HubConfig = {
  /** Names the keystore file; letters, digits, dot, dash, underscore. */
  hubId: string;
  vertical: Vertical;
  /** Where erp.db, hub.db and queue.db live. */
  dataDir: string;
  keystoreDir: string;
  /** Keystore passphrase. Defaults to the SAPPS_KS_PASS environment variable. */
  passphrase?: string;
  /** Create the key on first start. Off by default: a Hub that loses its key file should stop, not mint a new identity. */
  createKeyIfMissing?: boolean;
  /**
   * How old a received message may be, in milliseconds. Older messages are refused, which is what
   * lets replay records be pruned safely. Default 7 days; keep it longer than the longest time a
   * peer can stay offline with messages queued for you.
   */
  replayWindowMs?: number;
  /**
   * Give the Hub a libp2p node. The node uses the Hub key as its identity, listens for B2B messages,
   * and sends over libp2p streams. Give this or `transport`, not both.
   */
  network?: P2PCoreConfig;
  /**
   * Announce this Hub on the DHT. Needs `network`. What is announced is read from the Hub's record in
   * hub.db (see hub-tenancy), asked again for every announcement:
   *   - name, vertical and status come from the record; capabilities from the vertical's rule pack;
   *   - `active` and `suspended` Hubs are announced with that status;
   *   - `draft` Hubs (and a record that does not exist yet) are not announced;
   *   - when a Hub that was announced becomes `terminated`, one last record with status `suspended` goes out.
   * A status change made through hub-tenancy (`transitionHubStatus`, `activateHub`) is announced at once.
   * A change made any other way (raw SQL, another connection to hub.db) shows at the next announcement
   * (every `intervalMs`), or when you call `hub.presence.run()`. A record whose DID or vertical does not match this Hub is never announced.
   * Everything announced is public.
   */
  announce?: {
    /** The Hub's id in the tenancy record (hubs.hub_id). */
    hubId: string;
    /** Addresses to publish instead of the node's own (for example a public DNS name). */
    publicEndpoints?: string[];
    /** Default 10 minutes. */
    intervalMs?: number;
  };
  /**
   * Close and charge each billing month on its own (see hub-tenancy billing/scheduler.ts). At start and
   * every `intervalMs` it closes any finished month not yet closed, oldest first, and retries any charge
   * that failed. Problems are reported on the bus as `BusError` with event `billing`; billing never stops the Hub.
   */
  billing?: {
    /** The Hub's id in the tenancy record (hubs.hub_id). */
    hubId: string;
    paymentProcessor: PaymentProcessor;
    /** Default one hour. */
    intervalMs?: number;
  };
  /**
   * The Hub owner's own AI agent (BYO-Agent). Builds the registry, gateway, encrypted activity log
   * and HTTPS client on this Hub's key and hub.db. The agent's tools run through `domainApi`, by
   * default the erp-domain handler set on this Hub's erp.db (agentDomainApi.ts).
   * Nothing about the agent reaches billing, B2B messages or the DHT.
   */
  agent?: HubAgentConfig;
  /**
   * Asks a Seednode to acknowledge a seat block purchase (hub-tenancy purchaseSeatBlock). Seats unlock
   * only after this resolves; there is no optimistic unlock. Without it the Hub cannot buy seats, so a
   * draft Hub cannot be activated (onboarding says why). sApps has no Seednode client yet: give this
   * once one exists; tests pass a fake.
   */
  seatAck?: SeednodeAckFn;
  /**
   * The Seednode that confirms seat purchases. Needs `network`: the Hub dials it, sends a request
   * signed with the Hub key, and unlocks seats only on a reply signed by this DID (p2p-core
   * seatAck.ts). Ignored when `seatAck` is given.
   */
  seednode?: SeednodeContact;
  /**
   * DIDs allowed to ask this Hub for its signed health report (`/sapps/status/1.0.0`): role, network mode,
   * queue size, version. Each must be a did:key. Empty or missing (default): nobody. Needs `network`.
   */
  statusAllow?: readonly string[];
  /**
   * DIDs of client devices that may sign in to this Hub over P2P (/sapps/auth/1.0.0). Each must be a did:key.
   * Empty or missing (default): nobody. Needs 
etwork.
   */
  clientAllow?: readonly string[];
  /**
   * DIDs that may send signed start/stop/restart commands (/sapps/control/1.0.0). Each must be a did:key.
   * Empty or missing (default): nobody. A non-empty list needs `network` and `lifecycle`.
   */
  controlAllow?: readonly string[];
  /** What a command does to a service, and the fixed list of service names it may name. This code never starts a process itself. */
  lifecycle?: { services: readonly string[]; executor: LifecycleExecutor };
  /** Delivers a signed envelope to another Hub, for a Hub with no libp2p node (tests, custom transports). */
  transport?: TransportFn;
  newId?: () => string;
};

export type Hub = {
  /** This Hub's public identity (did:key). */
  readonly did: string;
  readonly vertical: Vertical;
  /** Internal event bus: emit 'PeerReconnected' when the transport connects; listen for 'BusError'. */
  readonly bus: EventBus;
  /** This Hub's private ERP database. */
  readonly erpDb: ErpDb;
  /** Tenancy database: Hub record, seat roster, billing events, seat purchases. */
  readonly tenancyDb: HubDb;
  /** Seat purchases left pending by the previous run, failed at this startup (no seats were added). */
  readonly staleSeatPurchasesFailed: number;
  /** Hand ERP modules this to send B2B messages (dispatchPurchaseOrder, ...). */
  readonly commandBus: B2BCommandBus;
  /** Dependencies for dispatchShipment / reportShipmentEvent, signing with the Hub key. */
  readonly custody: LocalDeps;
  /** Call from the transport layer for every inbound wire string. Throws if the message is rejected. */
  receive(envelopeJson: string): void;
  /** The libp2p node, or null when the Hub was started with a custom `transport`. */
  readonly node: HubNode | null;
  /** How the node found the network at startup: `online`, `island` (nobody reachable), or null with no node. */
  readonly networkMode: "online" | "island" | null;
  /** The network mode now: follows PeerDisconnected / PeerReconnected. */
  networkStatus(): "online" | "island";
  /** The name another Hub signed for itself in its public record, or null when never seen. Self-declared. */
  hubName(did: string): string | null;
  /** B2B messages waiting in the outbound queue for a peer. */
  outboundPending(): number;
  /** The monthly billing close. Null unless `billing` was configured. */
  readonly billing: BillingScheduler | null;
  /** Announces this Hub and remembers peers. Null unless `announce` was configured. */
  readonly presence: Presence | null;
  /** The Hub owner's agent: register, sessions, tool calls, chat. Null unless `agent` was configured. */
  readonly agent: HubAgent | null;
  /** The Seednode seat ACK from the config, or null: then no seat block can be bought. */
  readonly seatAck: SeednodeAckFn | null;
  /** Send everything waiting in the outbound queue now (call on startup once the transport is up). */
  drainNow(): ReturnType<typeof drainNow>;
  /** Stop the node, stop listening, and close the databases. Safe to call twice. */
  stop(): Promise<void>;
};

const SAFE_HUB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export async function startHub(config: HubConfig): Promise<Hub> {
  if (!SAFE_HUB_ID.test(config.hubId) || config.hubId.includes("..")) {
    throw new InvalidHubConfig("hubId may contain only letters, digits, '.', '-' and '_' (max 64)");
  }
  if ((config.network === undefined) === (config.transport === undefined)) {
    throw new InvalidHubConfig("give exactly one of `network` (libp2p) or `transport`");
  }
  if (config.clientAllow !== undefined) {
    if (!Array.isArray(config.clientAllow) || !config.clientAllow.every(isDidKey)) throw new InvalidHubConfig("clientAllow must be a list of did:key DIDs");
    if (config.clientAllow.length > 0 && !config.network) throw new InvalidHubConfig("`clientAllow` needs `network`");
  }
  if (config.controlAllow !== undefined) {
    if (!Array.isArray(config.controlAllow) || !config.controlAllow.every(isDidKey)) throw new InvalidHubConfig("controlAllow must be a list of did:key DIDs");
    if (config.controlAllow.length > 0 && !config.network) throw new InvalidHubConfig("`controlAllow` needs `network`");
    if (config.controlAllow.length > 0 && !config.lifecycle) throw new InvalidHubConfig("`controlAllow` needs `lifecycle` (an executor and a service list)");
  }
  if (config.statusAllow !== undefined) {
    if (!Array.isArray(config.statusAllow) || !config.statusAllow.every(isDidKey)) throw new InvalidHubConfig("statusAllow must be a list of did:key DIDs");
    if (config.statusAllow.length > 0 && !config.network) throw new InvalidHubConfig("`statusAllow` needs `network`");
  }
  if (config.billing) {
    if (!PublicHubMetadataSchema.pick({ hubId: true }).safeParse(config.billing).success) throw new InvalidHubConfig("billing.hubId is not valid");
    if (typeof config.billing.paymentProcessor?.charge !== "function") throw new InvalidHubConfig("billing.paymentProcessor needs a charge() function");
    if (config.billing.intervalMs !== undefined && !(config.billing.intervalMs >= 1_000)) throw new InvalidHubConfig("billing.intervalMs must be at least 1000");
  }
  if (config.announce) {
    if (!config.network) throw new InvalidHubConfig("`announce` needs `network`");
    const ok = PublicHubMetadataSchema.pick({ hubId: true }).safeParse(config.announce);
    if (!ok.success) throw new InvalidHubConfig(`announce: ${ok.error.issues[0]?.path.join(".") || "(root)"} is not valid`);
    if (config.announce.intervalMs !== undefined && !(config.announce.intervalMs >= 100)) throw new InvalidHubConfig("announce.intervalMs must be at least 100");
  }
  if (config.seednode && !config.seatAck) {
    if (!config.network) throw new InvalidHubConfig("`seednode` needs `network`");
    if (!config.seednode.did?.startsWith("did:key:") || !Array.isArray(config.seednode.addrs) || config.seednode.addrs.length === 0) {
      throw new InvalidHubConfig("seednode needs a did:key DID and at least one address");
    }
  }
  if (config.agent) {
    if (!PublicHubMetadataSchema.pick({ hubId: true }).safeParse(config.agent).success) throw new InvalidHubConfig("agent.hubId is not valid");
    if (config.agent.domainApi !== undefined && (typeof config.agent.domainApi !== "object" || config.agent.domainApi === null)) {
      throw new InvalidHubConfig("agent.domainApi must be an object of tool handlers");
    }
  }

  // 1. Keystore first. Wrong passphrase => loadKey throws, and nothing has been created yet.
  const keyOptions = { keystoreDir: config.keystoreDir, ...(config.passphrase !== undefined ? { passphrase: config.passphrase } : {}) };
  let key;
  if (keystoreExists(config.hubId, config.keystoreDir)) key = loadKey(config.hubId, keyOptions);
  else if (config.createKeyIfMissing) key = createKey(config.hubId, keyOptions);
  else throw new HubKeyMissing(config.hubId);
  const did = key.did;
  const newId = config.newId ?? randomUUID;

  // 2. Databases. Anything opened here is closed again if a later startup step fails.
  const closers: Array<() => void> = [];
  const network: NetworkParts = {};
  try {
    return await startWithKey(config, key, did, newId, closers, network);
  } catch (error) {
    // The node first: it may still be handing messages to the databases.
    await stopNetwork(network);
    for (const close of closers.reverse()) {
      try { close(); } catch { /* keep closing the rest */ }
    }
    throw error;
  }
}

type NetworkParts = { core?: P2PCore; presence?: Presence; unsubscribeStatus?: () => void };

async function stopNetwork(network: NetworkParts): Promise<void> {
  network.unsubscribeStatus?.();
  network.presence?.stop();
  try { await network.core?.stop(); } catch { /* nothing more to do */ }
}

async function startWithKey(
  config: HubConfig,
  key: KeystoreHandle,
  did: string,
  newId: () => string,
  closers: Array<() => void>,
  network: NetworkParts
): Promise<Hub> {
  mkdirSync(config.dataDir, { recursive: true });
  const erpDb = createErpDb(join(config.dataDir, "erp.db"));
  closers.push(() => erpDb.$client.close());
  runMigrations(erpDb);

  const tenancyDb = createHubDb(join(config.dataDir, "hub.db"));
  closers.push(() => tenancyDb.$client.close());
  runMigrationsTenancy(tenancyDb);
  // A seat purchase still pending from the last run has no request behind it: fail it, never unlock seats.
  const staleSeatPurchasesFailed = failStalePendingPurchases(tenancyDb);

  const queue = new Database(join(config.dataDir, "queue.db"));
  closers.push(() => queue.close());
  queue.pragma("journal_mode = WAL");

  // 3. P2P pipeline (p2p-core createP2PCore). The keystore handle signs and is the node identity;
  // queue.db holds the outbound queue, replay records (a replay is refused across restarts) and the
  // peer cache. Nothing listens until step 5, after the ERP is ready for inbound messages.
  // Read by the status handler on each request; set from the real start result below.
  let liveMode: "online" | "island" = config.network ? "island" : "online";
  const p2p = await createP2PCore({
    signer: key,
    db: queue,
    ...(config.network ? { network: config.network, reserveOnSeednodes: config.network.seednodeEndpoints.length > 0 } : { transport: config.transport! }),
    ...(config.network
      ? { status: { allow: config.statusAllow ?? [], role: "hub" as const, version: PACKAGE_VERSION, mode: () => liveMode, queue: () => pendingCount(queue) } }
      : {}),
    ...(config.network ? { auth: { allow: config.clientAllow ?? [] } } : {}),
    ...(config.network && config.lifecycle
      ? { control: { allow: config.controlAllow ?? [], services: config.lifecycle.services, executor: config.lifecycle.executor, audit: new JsonlAuditSink(join(config.dataDir, "control-audit.jsonl")) } }
      : {}),
    ...(config.replayWindowMs !== undefined ? { replayWindowMs: config.replayWindowMs } : {}),
  });
  network.core = p2p;
  const bus = p2p.bus;
  let networkMode: "online" | "island" | null = null;

  // 4. Route inbound messages into the ERP.
  const commandBus: B2BCommandBus = { emit: (event, payload) => bus.emit(event, payload) };
  const stopRouter = startB2BRouter(
    bus,
    {
      P2P: createP2PHandler(erpDb, { myDid: did, vertical: config.vertical, bus: commandBus, newId }),
      SupplyChain: createSupplyChainHandler(erpDb, { myDid: did, verify: verifyCustodySignature }),
    },
    { onError: (error) => bus.emit("BusError", { event: "B2BMessageReceived", error }) }
  );

  // 5. Network. Listen for B2B messages, then start the node: it dials its bootstrap peers (or the peer
  // cache) and reports `online` or `island`. Island is normal: the Hub works, messages queue, and the
  // drain loop sends them when a peer comes back.
  // createP2PCore.start also tries the outbound queue at once when a peer was reached.
  networkMode = await p2p.start();
  const node = p2p.node;
  if (node && config.network) {
    if (config.announce) {
      const announce = config.announce;
      const profileOf = (): HubProfile | null => {
        const record = getHubPublicProfile(tenancyDb, announce.hubId);
        if (!record) return null; // not provisioned yet
        if (record.did !== did || record.vertical !== config.vertical) {
          bus.emit("BusError", { event: "announce", error: new Error("hub record does not match this Hub's DID or vertical: not announced") });
          return null;
        }
        if (record.status !== "active" && record.status !== "suspended") return null; // draft or terminated
        return {
          hubId: record.hubId, vertical: record.vertical, name: record.name, status: record.status,
          capabilities: (Object.keys(VERTICAL_MODULES[record.vertical]) as ErpModule[]).filter((m) => VERTICAL_MODULES[record.vertical][m]),
          ...(announce.publicEndpoints ? { publicEndpoints: announce.publicEndpoints } : {}),
        };
      };
      network.presence = startPresence({
        node, bus, signer: key, config: config.network, peerCache: queue,
        intervalMs: announce.intervalMs ?? 600_000,
        profile: profileOf,
      });
      // A change of this Hub's status is announced at once, not at the next tick.
      const presence = network.presence;
      network.unsubscribeStatus = onHubStatusChange(tenancyDb, (change) => {
        if (change.hubId === announce.hubId) void presence.run();
      });
      if (networkMode === "online") void network.presence.run();
    }
  }

  // Live network mode: island after the last peer goes, online when one comes back. A Hub with a
  // custom transport starts online; its transport layer reports changes on the same events.
  liveMode = p2p.node ? (networkMode ?? "island") : "online";
  bus.on("PeerReconnected", () => { liveMode = "online"; });
  bus.on("PeerDisconnected", () => { liveMode = "island"; });

  // 6. Agent. Its sessions follow the live network mode.
  let agent: HubAgent | null = null;
  if (config.agent) {
    try {
      const domainApi = config.agent.domainApi
        ?? createErpAgentDomainApi({ erpDb, hubId: config.agent.hubId, did, vertical: config.vertical, commandBus, newId });
      const agentHubId = config.agent.hubId;
      agent = createHubAgent({
        config: config.agent, domainApi, vertical: config.vertical,
        hubState: (userDid) => buildAgentHubState({ tenancyDb, erpDb, hubId: agentHubId }, userDid),
        db: tenancyDb, signer: key, networkMode: () => liveMode,
      });
    } catch (error) {
      throw new InvalidHubConfig(`agent: ${error instanceof Error ? error.message : "could not be set up"}`);
    }
  }

  // 7. Billing: last, once everything it might report through is running.
  let billing: BillingScheduler | null = null;
  if (config.billing) {
    billing = startBillingScheduler(tenancyDb, {
      hubId: config.billing.hubId,
      paymentProcessor: config.billing.paymentProcessor,
      ...(config.billing.intervalMs !== undefined ? { intervalMs: config.billing.intervalMs } : {}),
      onError: (error) => bus.emit("BusError", { event: "billing", error }),
    });
    const scheduler = billing;
    closers.push(() => scheduler.stop()); // stopped before the databases close (closers run in reverse)
  }

  let stopped = false;
  return {
    did,
    vertical: config.vertical,
    bus,
    erpDb,
    tenancyDb,
    staleSeatPurchasesFailed,
    commandBus,
    custody: { bus: commandBus, myDid: did, vertical: config.vertical, sign: custodySignerFor(key), newId },
    receive: (envelopeJson) => {
      p2p.dispatch.receive(envelopeJson);
    },
    node: p2p.node,
    networkMode,
    networkStatus: () => liveMode,
    hubName: (otherDid) => (stopped ? null : hubNameFor(queue, otherDid)),
    outboundPending: () => (stopped ? 0 : pendingCount(queue)),
    presence: network.presence ?? null,
    agent,
    billing,
    seatAck: config.seatAck ?? (config.seednode && p2p.node ? createSeatAckClient(p2p.node, key, config.seednode) : null),
    drainNow: () => p2p.dispatch.drainNow(),
    stop: () => {
      if (stopped) return Promise.resolve();
      stopped = true;
      stopRouter();
      const closeDatabases = () => { for (const close of closers.reverse()) close(); };
      const stopping = stopNetwork(network); // send subscriber and drain loop stop at once, before any await
      if (!p2p.node) {
        closeDatabases(); // no node: close at once, as before
        return stopping;
      }
      // The node stops first so nothing arrives while the databases close.
      return stopping.finally(closeDatabases);
    },
  };
}
