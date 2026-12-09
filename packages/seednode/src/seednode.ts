/**
 * Start a Seednode: its own key (keystore), a libp2p node whose identity is that key, the seat list
 * in `<dataDir>/seednode.db`, and the seat-ACK handler.
 *
 *   const seed = await startSeednode({ seednodeId: "seed-1", dataDir, keystoreDir, passphrase, network })
 *   seed.did, seed.addrs   // give both to a Hub as `seednode: { did, addrs }`
 *   await seed.stop()
 *
 * It is also a circuit relay (v2): Hubs reserve a slot and clients reach them through it, within the
 * limits in `relay`. A Seednode holds no Hub data: only Hub DIDs and ids, purchase ids, block counts and times.
 */
import Database from "better-sqlite3";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createEventBus, createKey, createNode, keystoreExists, loadKey, publicKeyToDID, registerSeatAckHandler, registerStatusHandler, startNode, stopNode,
  parseNodeLimits, type HubNode, type NodeLimitsInput, type P2PCoreConfig, type RelayLimitsInput,
} from "@sapps/p2p-core";
import { globalGrantAdmit, initSeatRegistry, parseSeatLimits, recordSeatBlock, seatBlocksFor, type SeatLimitsInput } from "./registry.js";

const PACKAGE_VERSION: string = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

export type SeednodeConfig = {
  /** Names the keystore file. */
  seednodeId: string;
  dataDir: string;
  keystoreDir: string;
  passphrase: string;
  /** Create the key on first start; off by default, so a lost key stops the Seednode instead of minting a new identity. */
  createKeyIfMissing?: boolean;
  network: P2PCoreConfig;
  /** Circuit relay limits. Unset fields take the safe defaults of `parseRelayLimits` (p2p-core). The relay is always on. */
  relay?: RelayLimitsInput;
  /** Connection, stream and per-peer rate caps. Unset fields take the safe defaults of `parseNodeLimits` (p2p-core). */
  limits?: NodeLimitsInput;
  /** Seat-grant caps: rows per Hub DID, rows in total, and the all-Hubs grant rate. Unset fields take the defaults of `parseSeatLimits`. */
  seats?: SeatLimitsInput;
  /** DIDs allowed to ask for the signed health report (/sapps/status/1.0.0). Empty (default): nobody. */
  statusAllow?: readonly string[];
  now?: () => Date;
  /** Reported when a reply cannot be sent or a decision fails. Default: ignore. */
  onError?: (error: unknown) => void;
};

export type Seednode = {
  readonly did: string;
  readonly node: HubNode;
  /** Dialable addresses, each ending in this Seednode's peer id. */
  readonly addrs: string[];
  seatBlocksFor(hubDid: string): number;
  stop(): Promise<void>;
};

export class SeednodeKeyMissing extends Error {
  constructor(public readonly seednodeId: string) {
    super(`SeednodeKeyMissing: no keystore entry for '${seednodeId}'. Create one first, or pass createKeyIfMissing.`);
    this.name = "SeednodeKeyMissing";
  }
}

export async function startSeednode(config: SeednodeConfig): Promise<Seednode> {
  const exists = keystoreExists(config.seednodeId, config.keystoreDir);
  if (!exists && !config.createKeyIfMissing) throw new SeednodeKeyMissing(config.seednodeId);
  const keyOptions = { keystoreDir: config.keystoreDir, passphrase: config.passphrase };
  const key = exists ? loadKey(config.seednodeId, keyOptions) : createKey(config.seednodeId, keyOptions);

  mkdirSync(config.dataDir, { recursive: true });
  const db = new Database(join(config.dataDir, "seednode.db"));
  let node: HubNode | null = null;
  try {
    db.pragma("journal_mode = WAL");
    initSeatRegistry(db);
    const limits = parseNodeLimits(config.limits);
    const seatLimits = parseSeatLimits(config.seats);
    node = await createNode(config.network, { identity: key, relayServer: config.relay ?? {}, limits });
    const now = config.now ?? (() => new Date());
    const stopHandler = await registerSeatAckHandler(node, key, (req) => recordSeatBlock(db, req, now(), seatLimits), {
      now, limits, admit: globalGrantAdmit(seatLimits, () => now().getTime()), ...(config.onError ? { onError: config.onError } : {}),
    });
    const stopStatus = await registerStatusHandler(node, key, {
      role: "seednode", version: PACKAGE_VERSION, info: () => ({ mode: "online" }), allow: () => config.statusAllow ?? [], now, limits,
      ...(config.onError ? { onError: config.onError } : {}),
    });
    await startNode(node, createEventBus());
    const started = node;
    let stopped = false;
    return {
      did: publicKeyToDID(key.publicKey),
      node: started,
      addrs: started.getMultiaddrs().map((a) => a.toString()),
      seatBlocksFor: (hubDid) => seatBlocksFor(db, hubDid),
      async stop() {
        if (stopped) return;
        stopped = true;
        await stopHandler().catch(() => {});
        await stopStatus().catch(() => {});
        await stopNode(started);
        db.close();
      },
    };
  } catch (error) {
    if (node) await stopNode(node).catch(() => {});
    db.close();
    throw error;
  }
}
