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

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { Vertical } from "@sapps/shared-schemas";
import {
  SqliteReplayGuard, createEventBus, createKey, drainNow, initOutboundQueue, keystoreExists, loadKey,
  receiveEnvelope, startDrainLoop, startSendSubscriber,
  type DispatchContext, type EventBus, type KeystoreHandle, type TransportFn,
} from "@sapps/p2p-core";
import { createErpDb, runMigrations, type ErpDb } from "@sapps/erp-domain/db";
import { createHubDb, runMigrations as runMigrationsTenancy, type HubDb } from "@sapps/hub-tenancy/db";
import { failStalePendingPurchases } from "@sapps/hub-tenancy";
import {
  createP2PHandler, createSupplyChainHandler, startB2BRouter,
  type B2BCommandBus, type LocalDeps,
} from "@sapps/erp-domain";
import { custodySignerFor, verifyCustodySignature } from "./custodyCrypto.js";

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
  /** Delivers a signed envelope to another Hub. The real libp2p transport plugs in here. */
  transport: TransportFn;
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
  /** Send everything waiting in the outbound queue now (call on startup once the transport is up). */
  drainNow(): ReturnType<typeof drainNow>;
  /** Stop listening and close the databases. */
  stop(): void;
};

const SAFE_HUB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export async function startHub(config: HubConfig): Promise<Hub> {
  if (!SAFE_HUB_ID.test(config.hubId) || config.hubId.includes("..")) {
    throw new InvalidHubConfig("hubId may contain only letters, digits, '.', '-' and '_' (max 64)");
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
  try {
    return await startWithKey(config, key, did, newId, closers);
  } catch (error) {
    for (const close of closers.reverse()) {
      try { close(); } catch { /* keep closing the rest */ }
    }
    throw error;
  }
}

async function startWithKey(
  config: HubConfig,
  key: KeystoreHandle,
  did: string,
  newId: () => string,
  closers: Array<() => void>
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
  initOutboundQueue(queue);

  // 3. P2P pipeline. The keystore handle signs; a message received twice is rejected, across restarts.
  const bus = createEventBus();
  const ctx: DispatchContext = {
    signer: key,
    db: queue,
    bus,
    transport: config.transport,
    // Stored in queue.db, so a replay is still rejected after a restart.
    replayGuard: new SqliteReplayGuard(queue, config.replayWindowMs !== undefined ? { maxAgeMs: config.replayWindowMs } : {}),
  };
  const stopSend = startSendSubscriber(ctx);
  const stopDrain = startDrainLoop(ctx);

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
      receiveEnvelope(envelopeJson, { bus, hubDid: did, replayGuard: ctx.replayGuard });
    },
    drainNow: () => drainNow(ctx),
    stop: () => {
      if (stopped) return;
      stopped = true;
      stopRouter();
      stopDrain();
      stopSend();
      for (const close of closers.reverse()) close();
    },
  };
}
