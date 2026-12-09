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
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  createEventBus, createKey, createNode, keystoreExists, loadKey, publicKeyToDID, registerSeatAckHandler, startNode, stopNode,
  type HubNode, type P2PCoreConfig, type RelayLimitsInput,
} from "@sapps/p2p-core";
import { initSeatRegistry, recordSeatBlock, seatBlocksFor } from "./registry.js";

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
    node = await createNode(config.network, { identity: key, relayServer: config.relay ?? {} });
    const now = config.now ?? (() => new Date());
    const stopHandler = await registerSeatAckHandler(node, key, (req) => recordSeatBlock(db, req, now()), {
      now, ...(config.onError ? { onError: config.onError } : {}),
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
