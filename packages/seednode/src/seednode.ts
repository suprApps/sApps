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
import { createSecureContext } from "node:tls";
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
  /**
   * PEM certificate chain and private key for the secure WebSocket listener (`wss`). A page served over https can only dial `wss`,
   * so production sets this. Needs a `/tls/ws` entry in `network.listenAddrs` and `announceHost`. Plain `/ws` is for local tests and dev only.
   * Both files are read once at start. The key is never logged.
   */
  tls?: { certPath: string; keyPath: string };
  /** The DNS name the certificate is valid for. `addrs` announce `/dns4/<announceHost>/tcp/<port>/tls/ws` so browsers see a name that matches the cert. Required with `tls`. */
  announceHost?: string;
  /**
   * Public addresses to announce instead of the listen addresses, for a Seednode behind a proxy or tunnel
   * (Cloudflare Tunnel: listen `/ip4/127.0.0.1/tcp/4101/ws`, announce `/dns4/seed.example.com/tcp/443/tls/ws`).
   * Each is `/dns4|dns6/<host>/tcp/<port>/tls/ws` (or `/wss`) with no `/p2p/` part; `addrs` adds the peer id.
   * The listener itself is unchanged: this only changes what `addrs` reports. When set, `addrs` lists only these.
   */
  announceAddrs?: readonly string[];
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

export class SeednodeTlsError extends Error {
  constructor(detail: string) {
    super(`SeednodeTlsError: ${detail}`);
    this.name = "SeednodeTlsError";
  }
}

export class SeednodeAnnounceError extends Error {
  constructor(detail: string) {
    super(`SeednodeAnnounceError: ${detail}`);
    this.name = "SeednodeAnnounceError";
  }
}

const HOST_RE = /^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const isTlsWs = (addr: string): boolean => addr.includes("/tls/ws") || addr.endsWith("/wss");

/** Check the TLS settings and read both files once. Messages carry paths and reasons, never file contents. */
function loadTls(config: SeednodeConfig): { cert: Buffer; key: Buffer } | null {
  const listensSecure = config.network.listenAddrs.some(isTlsWs);
  if (!config.tls) {
    if (listensSecure) throw new SeednodeTlsError("a /tls/ws listen address needs the tls setting (certPath and keyPath)");
    return null;
  }
  if (!listensSecure) throw new SeednodeTlsError("tls is set but network.listenAddrs has no /tls/ws address to serve it on");
  if (!config.announceHost || !HOST_RE.test(config.announceHost)) throw new SeednodeTlsError("tls needs announceHost: the DNS name the certificate is valid for");
  const read = (what: string, path: string): Buffer => {
    try {
      return readFileSync(path);
    } catch (error) {
      throw new SeednodeTlsError(`cannot read the ${what} file ${path} (${(error as NodeJS.ErrnoException).code ?? "read error"})`);
    }
  };
  const cert = read("certificate", config.tls.certPath);
  const key = read("private key", config.tls.keyPath);
  try {
    createSecureContext({ cert, key }); // throws when a file is not PEM or the key does not match the certificate
  } catch {
    throw new SeednodeTlsError(`the certificate ${config.tls.certPath} and the key ${config.tls.keyPath} are not a valid matching PEM pair`);
  }
  return { cert, key };
}

const ANNOUNCE_RE = /^\/(?:dns4|dns6)\/([^/]+)\/tcp\/(\d{1,5})\/(?:tls\/ws|wss)$/;

/** Check each announce address: a DNS name, a port, a secure WebSocket, nothing else. */
function checkAnnounce(addrs: readonly string[]): void {
  for (const a of addrs) {
    const m = ANNOUNCE_RE.exec(a);
    if (!m || !HOST_RE.test(m[1]!) || Number(m[2]) < 1 || Number(m[2]) > 65_535) {
      throw new SeednodeAnnounceError(`announceAddrs entry '${a}' must look like /dns4/<host>/tcp/<port>/tls/ws`);
    }
  }
}

/** A secure listener is announced by its DNS name: /ip4/<ip>/tcp/<port>/tls/ws/p2p/<id> becomes /dns4/<host>/tcp/<port>/tls/ws/p2p/<id>. */
function announced(addr: string, host: string | undefined): string | null {
  if (!isTlsWs(addr)) return addr;
  if (!host) return null;
  const m = /^\/(?:ip4|ip6)\/[^/]+(\/tcp\/\d+\/tls\/ws(?:\/p2p\/.+)?)$/.exec(addr);
  return m ? `/dns4/${host}${m[1]}` : null;
}

export async function startSeednode(config: SeednodeConfig): Promise<Seednode> {
  const tls = loadTls(config);
  if (config.announceAddrs) checkAnnounce(config.announceAddrs);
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
    node = await createNode(config.network, { identity: key, relayServer: config.relay ?? {}, limits, ...(tls ? { tls } : {}) });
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
      addrs: config.announceAddrs && config.announceAddrs.length > 0
        ? [...new Set(config.announceAddrs.map((a) => `${a}/p2p/${started.peerId.toString()}`))]
        : [...new Set(started.getMultiaddrs().map((a) => announced(a.toString(), config.announceHost)).filter((a): a is string => a !== null))],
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
