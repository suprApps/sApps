/**
 * Start a Hub and its UI from one config file: the code behind `pnpm -F @sapps/hub-node start`.
 *
 *   SAPPS_KS_PASS=... pnpm -F @sapps/hub-node start -- --config ./hub.config.json
 *
 * Steps:
 *   1. Read and check the config (strict; paths are relative to the config file).
 *   2. Start the Hub (keystore, databases, P2P). Without `network`, the Hub runs offline: messages
 *      are queued, nothing is sent.
 *   3. Make the Hub's tenancy record as a draft if it does not exist yet (the UI then shows onboarding),
 *      and, on a Hub with no users yet, make `userDid` its first owner (write-once).
 *   4. Start the UI server on 127.0.0.1 and print the URL to open. The URL holds the access token.
 *
 * The keystore passphrase comes only from SAPPS_KS_PASS, never from the config file.
 */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { VerticalSchema } from "@sapps/shared-schemas";
import { DEFAULT_DIRECTORY_PEERS, P2PCoreConfigSchema } from "@sapps/p2p-core";
import { bootstrapOwner, createHub, getActiveHubUser, getHubPublicProfile, OwnerAlreadySet } from "@sapps/hub-tenancy";
import { startHub, type Hub } from "./startHub.js";
import { refreshJoinedSeednodes } from "./join.js";
import { startUiServer, type UiServer } from "./uiServer.js";
import { startPublicServer, type PublicServer } from "./publicServer.js";

export const HubRunConfigSchema = z.strictObject({
  /** Names the keystore entry: letters, digits, '.', '-', '_'. */
  hubId: z.string().min(1).max(64),
  /** The Hub's id in the tenancy record. */
  tenancyHubId: z.uuid(),
  name: z.string().trim().min(1).max(100),
  vertical: VerticalSchema,
  dataDir: z.string().min(1),
  keystoreDir: z.string().min(1),
  /** Who uses the UI. Must be an active Hub user to chat with the agent. */
  userDid: z.string().startsWith("did:"),
  /** The owner's display name. On a Hub with no users yet, `userDid` becomes its owner (once). */
  ownerName: z.string().trim().min(1).max(100).default("Owner"),
  /** Make the Hub key on the first start. Default false: a lost key file should stop the Hub. */
  createKeyIfMissing: z.boolean().default(false),
  ui: z.strictObject({
    /** The UI build. Default: packages/ui/build next to this package. */
    dir: z.string().min(1).optional(),
    /** Default 0: any free port. */
    port: z.number().int().min(0).max(65_535).default(0),
  }).default({ port: 0 }),
  /** libp2p settings. Without them the Hub runs offline. */
  network: P2PCoreConfigSchema.optional(),
  /** Announce the Hub on the DHT (needs `network`). */
  announce: z.boolean().default(false),
  /**
   * The guest door (EatOut, catalogue: public menu and guest orders). Off unless given. It is reachable by
   * whoever can reach `host:port`. With `tls` it speaks HTTPS; without it, plain HTTP (a LAN, or
   * behind a proxy that does TLS).
   */
  public: z.strictObject({
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65_535),
    /** PEM files, relative to this config file. The key file should be readable by the Hub's user only. */
    tls: z.strictObject({ certFile: z.string().min(1), keyFile: z.string().min(1) }).optional(),
  }).optional(),
  /** DIDs that may ask for the signed health report (/sapps/status/1.0.0). Default: none. Needs `network` to have any entry. */
  statusAllow: z.array(z.string().startsWith("did:key:").max(200)).max(100).default([]),
  /** DIDs of client devices that may sign in over P2P (/sapps/auth/1.0.0). Default: none. Needs 
etwork to have any entry. */
  clientAllow: z.array(z.string().startsWith("did:key:").max(200)).max(100).default([]),
  /** DIDs that may send signed start/stop/restart (/sapps/control/1.0.0). Default: none. A non-empty list also needs a lifecycle executor, which this config cannot name yet, so the Hub refuses to start with one. */
  controlAllow: z.array(z.string().startsWith("did:key:").max(200)).max(100).default([]),
  /** Directory Seednodes to ask for a Seednode's address when joining with a connection code (multiaddrs ending in /p2p/<id>). The Hub's own Seednodes are asked too. Default (field left out): `DEFAULT_DIRECTORY_PEERS`, the owner's Seednode at seed.daup.co.za. `[]` means none. */
  directoryPeers: z.array(z.string().startsWith("/").max(512)).max(8).default([...DEFAULT_DIRECTORY_PEERS]),
  /** DIDs of Seednodes joined with a v2 connection code. Their current address is looked up at every start. Written by `join`. */
  joinedSeednodes: z.array(z.string().startsWith("did:key:").max(200)).max(8).default([]),
  /** The Seednode that confirms seat purchases (needs `network`); printed by `pnpm -F @sapps/seednode start`. */
  seednode: z.strictObject({
    did: z.string().startsWith("did:key:").max(200),
    addrs: z.array(z.string().startsWith("/").max(512)).min(1).max(8),
  }).optional(),
});
export type HubRunConfig = z.infer<typeof HubRunConfigSchema>;

export class InvalidRunConfig extends Error {
  constructor(detail: string) {
    super(`InvalidRunConfig: ${detail}`);
    this.name = "InvalidRunConfig";
  }
}

export type RunningHub = {
  hub: Hub;
  ui: UiServer;
  /** The guest door (EatOut), or null when `public` is not in the config. */
  publicServer: PublicServer | null;
  /** True when this start made `userDid` the Hub's first owner. */
  ownerCreated: boolean;
  /** False when `userDid` is not an active Hub user: the UI works, the agent chat refuses. */
  userActive: boolean;
  stop(): Promise<void>;
};

/** `--config <path>` from the command line. */
export function parseArgs(argv: readonly string[]): { configPath: string } {
  const args = argv.filter((a) => a !== "--");
  const i = args.indexOf("--config");
  const path = i >= 0 ? args[i + 1] : undefined;
  if (!path || path.startsWith("--")) throw new InvalidRunConfig("usage: start --config <path to hub config JSON>");
  return { configPath: path };
}

/** Read the PEM files named in `public.tls`. The key's text never goes into an error message. */
function readTlsFiles(tls: { certFile: string; keyFile: string }): { cert: string; key: string } {
  const read = (path: string, what: string) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      throw new InvalidRunConfig(`public.tls: cannot read the ${what} file ${path}`);
    }
  };
  return { cert: read(tls.certFile, "certificate"), key: read(tls.keyFile, "key") };
}

const DEFAULT_UI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../ui/build");

/** Read and check a config file. Paths in it are taken relative to the file. */
export function loadRunConfig(configPath: string): HubRunConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    throw new InvalidRunConfig(`cannot read JSON from ${configPath}`);
  }
  const parsed = HubRunConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new InvalidRunConfig(`${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  if (parsed.data.announce && !parsed.data.network) throw new InvalidRunConfig("announce needs network");
  if (parsed.data.seednode && !parsed.data.network) throw new InvalidRunConfig("seednode needs network");
  const base = dirname(resolve(configPath));
  const at = (p: string) => (isAbsolute(p) ? p : resolve(base, p));
  const c = parsed.data;
  return {
    ...c, dataDir: at(c.dataDir), keystoreDir: at(c.keystoreDir), ui: { ...c.ui, ...(c.ui.dir ? { dir: at(c.ui.dir) } : {}) },
    ...(c.public ? { public: { ...c.public, ...(c.public.tls ? { tls: { certFile: at(c.public.tls.certFile), keyFile: at(c.public.tls.keyFile) } } : {}) } } : {}),
  };
}

export async function runHub(configIn: HubRunConfig, env: { SAPPS_KS_PASS?: string | undefined }): Promise<RunningHub> {
  const passphrase = env.SAPPS_KS_PASS;
  if (!passphrase) throw new InvalidRunConfig("set SAPPS_KS_PASS to the keystore passphrase");
  const config = await refreshJoinedSeednodes(configIn);

  const hub = await startHub({
    hubId: config.hubId,
    vertical: config.vertical,
    dataDir: config.dataDir,
    keystoreDir: config.keystoreDir,
    passphrase,
    createKeyIfMissing: config.createKeyIfMissing,
    ...(config.network
      ? { network: config.network, ...(config.announce ? { announce: { hubId: config.tenancyHubId } } : {}) }
      : { transport: async () => { throw new Error("offline: no network configured"); } }),
    ...(config.seednode ? { seednode: config.seednode } : {}),
    statusAllow: config.statusAllow,
    clientAllow: config.clientAllow,
    controlAllow: config.controlAllow,
    agent: { hubId: config.tenancyHubId },
  });

  // No network: say so, so the UI shows the offline banner and the agent drops online-only tools.
  if (!config.network) hub.bus.emit("PeerDisconnected", { peerId: "no-network-configured" });

  const servers: Array<{ close(): Promise<void> }> = [];
  try {
    const record = getHubPublicProfile(hub.tenancyDb, config.tenancyHubId);
    if (!record) {
      createHub(hub.tenancyDb, { name: config.name, vertical: config.vertical }, { issueDid: () => ({ did: hub.did }), newId: () => config.tenancyHubId });
    } else if (record.did !== hub.did || record.vertical !== config.vertical) {
      throw new InvalidRunConfig("the tenancy record does not match this Hub's key or vertical");
    }
    // First start: the UI user becomes the owner. Write-once; later starts change nothing.
    let ownerCreated = false;
    if (!getActiveHubUser(hub.tenancyDb, config.tenancyHubId, config.userDid)) {
      try {
        bootstrapOwner(hub.tenancyDb, config.tenancyHubId, { did: config.userDid, name: config.ownerName });
        ownerCreated = true;
      } catch (error) {
        if (!(error instanceof OwnerAlreadySet)) throw error;
        // The Hub already has users and this DID is not an active one: it can use the UI, not chat.
      }
    }
    const userActive = getActiveHubUser(hub.tenancyDb, config.tenancyHubId, config.userDid) !== null;
    const staticDir = config.ui.dir ?? DEFAULT_UI_DIR;
    const ui = await startUiServer(hub, { hubId: config.tenancyHubId, userDid: config.userDid, staticDir, port: config.ui.port });
    servers.push(ui);
    // The guest door (EatOut) only when the config asks for it.
    const publicServer = config.public
      ? await startPublicServer(hub, {
        hubId: config.tenancyHubId, host: config.public.host, port: config.public.port, staticDir,
        ...(config.public.tls ? { tls: readTlsFiles(config.public.tls) } : {}),
      })
      : null;
    if (publicServer) servers.push(publicServer);
    let stopped = false;
    return {
      hub,
      ui,
      publicServer,
      ownerCreated,
      userActive,
      async stop() {
        if (stopped) return;
        stopped = true;
        for (const s of servers.reverse()) await s.close();
        await hub.stop();
      },
    };
  } catch (error) {
    for (const s of servers.reverse()) await s.close().catch(() => {});
    await hub.stop();
    throw error;
  }
}
