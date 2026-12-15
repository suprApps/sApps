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
  encodeConnectionCode, registerAddrDirectory, type AddrDirectory,
} from "@sapps/p2p-core";
import { startAddrPublisher, type AddrPublisher } from "./addrPublisher.js";
import { buildReport, probeInternet, startHealth, type HealthServer } from "./health.js";
import { TunnelSupervisor, type TunnelOptions, type TunnelStatus } from "./tunnel.js";
import { ExternalTunnelWatcher, type ExternalTunnelOptions } from "./externalTunnel.js";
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
  /**
   * Automatic public address: run a Cloudflare quick tunnel (cloudflared) to the local ws listener and announce its
   * `*.trycloudflare.com` name. `addrs` is empty until the name answers, follows each new name, and is empty while the tunnel is down.
   * The listener must be `/ip4/127.0.0.1/tcp/<port>/ws`. Not combined with `announceAddrs`. Options other than `cloudflaredPath` are for tests.
   */
  tunnel?: Omit<TunnelOptions, "localPort" | "onAddress" | "onChange">;
  /**
   * Same public address, but cloudflared runs as its own Windows service (sapps-seednode-tunnel) with `--metrics 127.0.0.1:<metricsPort>`.
   * The Seednode only reads its name from there, so a Seednode crash keeps the tunnel and its name. Not combined with `tunnel` or `announceAddrs`.
   */
  tunnelService?: Omit<ExternalTunnelOptions, "onAddress" | "onChange">;
  /** Local health report: GET http://127.0.0.1:<port>/health and, when set, a status file rewritten on every change. Port 0 picks a free one. */
  health?: { port: number; statusFile?: string };
  /** Test hook: replaces the internet check that tells "no internet" from "public address down". */
  internetProbe?: () => Promise<boolean>;
  /**
   * Directory peers (multiaddrs ending in /p2p/<id>): other Seednodes that store and serve this Seednode's signed address
   * record, so a Hub can find it from the connection code alone. Default here: none (tests stay offline); the config file (run.ts) defaults to `DEFAULT_DIRECTORY_PEERS`.
   * `network.seednodeEndpoints` are used too. This Seednode is itself a directory peer (limits: `maxDirectoryRecords`, `rate.addr`).
   */
  directoryPeers?: readonly string[];
  /** Tests and local development only: sign and accept ws and IP addresses in address records. Not in the config file. */
  allowLocalAddrs?: boolean;
  /** Called with the new `addrs` whenever the tunnel brings a new public address (or loses it). */
  onAddrsChange?: (addrs: string[]) => void;
  now?: () => Date;
  /** Reported when a reply cannot be sent or a decision fails. Default: ignore. */
  onError?: (error: unknown) => void;
};

export type Seednode = {
  readonly did: string;
  /** The connection code (v2): `SEED-XXXX-...`. It depends on the key only, so it stays the same when the public address changes. */
  readonly connectionCode: string;
  /** The address records this Seednode holds: its own, and those other Seednodes published to it. */
  readonly directory: AddrDirectory;
  readonly node: HubNode;
  /** Dialable addresses, each ending in this Seednode's peer id. */
  readonly addrs: string[];
  /** Tunnel state while `tunnel` is set, else null. */
  tunnelStatus(): TunnelStatus | null;
  /** Port of the local health endpoint, or null when `health` is not set. */
  readonly healthPort: number | null;
  seatBlocksFor(hubDid: string): number;
  stop(): Promise<void>;
};

export class SeednodeKeyMissing extends Error {
  constructor(public readonly seednodeId: string) {
    super(`SeednodeKeyMissing: no keystore entry for '${seednodeId}'. Create one first, or pass createKeyIfMissing.`);
    this.name = "SeednodeKeyMissing";
  }
}

/** The key file is there but the passphrase does not open it. The message holds no secret. */
export class SeednodeBadPassphrase extends Error {
  constructor() {
    super("SeednodeBadPassphrase: the passphrase does not open the Seednode key");
    this.name = "SeednodeBadPassphrase";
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
  if (config.tunnel && config.tunnelService) throw new SeednodeAnnounceError("tunnel and tunnelService cannot both be set");
  if ((config.tunnel || config.tunnelService) && config.announceAddrs?.length) throw new SeednodeAnnounceError("tunnel and announceAddrs cannot both be set");
  const exists = keystoreExists(config.seednodeId, config.keystoreDir);
  if (!exists && !config.createKeyIfMissing) throw new SeednodeKeyMissing(config.seednodeId);
  const keyOptions = { keystoreDir: config.keystoreDir, passphrase: config.passphrase };
  let key: ReturnType<typeof loadKey>;
  try {
    key = exists ? loadKey(config.seednodeId, keyOptions) : createKey(config.seednodeId, keyOptions);
  } catch {
    throw new SeednodeBadPassphrase(); // the keystore's own message is dropped: it can name files
  }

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
    const addrDirectory = await registerAddrDirectory(node, { limits, now, ...(config.allowLocalAddrs ? { allowLocalAddrs: true } : {}), ...(config.onError ? { onError: config.onError } : {}) });
    await startNode(node, createEventBus());
    const started = node;
    const id = started.peerId.toString();
    let tunnelAddr: string | null = null;
    let supervisor: { start(): void; stop(): Promise<void>; getStatus(): TunnelStatus } | null = null;
    const hasTunnel = Boolean(config.tunnel || config.tunnelService);
    let health: HealthServer | null = null;
    let internet: boolean | null = null;
    let internetTimer: NodeJS.Timeout | null = null;
    const listAddrs = (): string[] =>
      hasTunnel
        ? tunnelAddr ? [`${tunnelAddr}/p2p/${id}`] : []
        : config.announceAddrs && config.announceAddrs.length > 0
          ? [...new Set(config.announceAddrs.map((a) => `${a}/p2p/${id}`))]
          : [...new Set(started.getMultiaddrs().map((a) => announced(a.toString(), config.announceHost)).filter((a): a is string => a !== null))];
    const did = publicKeyToDID(key.publicKey);
    const connectionCode = encodeConnectionCode(did);
    let publisher: AddrPublisher | null = null;
    const onAddress = (a: string | null): void => { tunnelAddr = a; config.onAddrsChange?.(listAddrs()); void publisher?.publishNow(); };
    if (config.tunnelService) {
      supervisor = new ExternalTunnelWatcher({
        ...config.tunnelService, now,
        onAddress,
        onChange: () => health?.update(),
      });
    } else if (config.tunnel) {
      const local = started.getMultiaddrs().map((a) => /^\/ip4\/127\.0\.0\.1\/tcp\/(\d+)\/ws(?:\/|$)/.exec(a.toString())).find((m) => m);
      if (!local) throw new SeednodeAnnounceError("tunnel needs network.listenAddrs to hold /ip4/127.0.0.1/tcp/<port>/ws");
      supervisor = new TunnelSupervisor({
        configFile: join(config.dataDir, "cloudflared-quick.yml"), ...config.tunnel, localPort: Number(local[1]), now,
        onAddress,
        onChange: () => health?.update(),
      });
    }
    publisher = startAddrPublisher({
      node: started, signer: key, directory: addrDirectory.directory, addrs: listAddrs, now,
      peers: [...new Set([...(config.directoryPeers ?? []), ...config.network.seednodeEndpoints])],
      ...(config.allowLocalAddrs ? { allowLocalAddrs: true } : {}), ...(config.onError ? { onError: config.onError } : {}),
    });
    if (config.health) {
      health = await startHealth({
        port: config.health.port, statusFile: config.health.statusFile,
        report: () => {
          const tunnel = supervisor?.getStatus() ?? null;
          return buildReport({ did, version: PACKAGE_VERSION, addr: listAddrs()[0] ?? null, joinCode: connectionCode, tunnel, name: config.seednodeId, internet, healthPortBusy: Boolean(health?.listenError), ownAddress: !hasTunnel && Boolean(config.announceAddrs?.length) }, now());
        },
      });
      // A busy health port must not stop the Seednode: the status file still works.
      if (health.listenError) config.onError?.(new Error(`health endpoint not started on 127.0.0.1:${config.health.port} (${health.listenError})`));
    }
    supervisor?.start();
    if (supervisor) {
      // Asked only while the public address is not up: it tells "no internet" from "public address down".
      const probe = config.internetProbe ?? probeInternet;
      internetTimer = setInterval(() => {
        void (async () => {
          const next = supervisor!.getStatus().state === "up" ? null : await probe().catch(() => false);
          if (next !== internet) { internet = next; health?.update(); }
        })();
      }, 3_000);
      internetTimer.unref();
    }
    void publisher.publishNow();
    let stopped = false;
    return {
      did,
      connectionCode,
      directory: addrDirectory.directory,
      node: started,
      get addrs() { return listAddrs(); },
      tunnelStatus: () => supervisor?.getStatus() ?? null,
      healthPort: health?.port ?? null,
      seatBlocksFor: (hubDid) => seatBlocksFor(db, hubDid),
      async stop() {
        if (stopped) return;
        stopped = true;
        publisher?.stop();
        if (internetTimer) clearInterval(internetTimer);
        await supervisor?.stop();
        await health?.stop();
        await stopHandler().catch(() => {});
        await stopStatus().catch(() => {});
        await addrDirectory.stop().catch(() => {});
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
