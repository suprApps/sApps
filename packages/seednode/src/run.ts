/**
 * Start a Seednode from one config file: the code behind `pnpm -F @sapps/seednode start`.
 *
 *   SAPPS_KS_PASS=... pnpm -F @sapps/seednode start -- --config ./seednode.config.json
 *
 * The config is strict and its paths are relative to the file. The keystore passphrase comes only
 * from SAPPS_KS_PASS, never from the config file.
 */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { NodeLimitsSchema, P2PCoreConfigSchema, RelayLimitsSchema } from "@sapps/p2p-core";
import { SeatLimitsSchema } from "./registry.js";
import { startSeednode, type Seednode } from "./seednode.js";

export const SeednodeRunConfigSchema = z.strictObject({
  /** Names the keystore entry: letters, digits, '.', '-', '_'. */
  seednodeId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  dataDir: z.string().min(1),
  keystoreDir: z.string().min(1),
  /** Make the key on the first start. Default false: a lost key file should stop the Seednode. */
  createKeyIfMissing: z.boolean().default(false),
  network: P2PCoreConfigSchema,
  /** Relay limits; every field is optional and has a safe default (see p2p-core relay.ts). */
  relay: RelayLimitsSchema.optional(),
  /** Connection, stream and rate caps; every field is optional and has a safe default (see p2p-core limits.ts). */
  limits: NodeLimitsSchema.optional(),
  /** Seat-grant caps; every field is optional and has a safe default (see registry.ts). */
  seats: SeatLimitsSchema.optional(),
  /** DIDs that may ask for the signed health report (/sapps/status/1.0.0). Default: none. */
  statusAllow: z.array(z.string().startsWith("did:key:").max(200)).max(100).default([]),
  /** PEM files for the secure WebSocket (wss) listener; paths are relative to this file. Production needs it: an https page cannot dial plain ws. */
  tls: z.strictObject({ certPath: z.string().min(1), keyPath: z.string().min(1) }).optional(),
  /** DNS name in the certificate. Announced as /dns4/<announceHost>/tcp/<port>/tls/ws. Required with tls. */
  announceHost: z.string().min(1).max(253).optional(),
  /** Public addresses to announce when a proxy or tunnel sits in front, e.g. ["/dns4/seed.example.com/tcp/443/tls/ws"]. Replaces the listen addresses in what the Seednode prints. */
  announceAddrs: z.array(z.string().startsWith("/").max(300)).max(8).optional(),
});
export type SeednodeRunConfig = z.infer<typeof SeednodeRunConfigSchema>;

export class InvalidSeednodeConfig extends Error {
  constructor(detail: string) {
    super(`InvalidSeednodeConfig: ${detail}`);
    this.name = "InvalidSeednodeConfig";
  }
}

/** `--config <path>` from the command line. */
export function parseSeednodeArgs(argv: readonly string[]): { configPath: string } {
  const args = argv.filter((a) => a !== "--");
  const i = args.indexOf("--config");
  const path = i >= 0 ? args[i + 1] : undefined;
  if (!path || path.startsWith("--")) throw new InvalidSeednodeConfig("usage: start --config <path to seednode config JSON>");
  return { configPath: path };
}

export function loadSeednodeConfig(configPath: string): SeednodeRunConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    throw new InvalidSeednodeConfig(`cannot read JSON from ${configPath}`);
  }
  const parsed = SeednodeRunConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new InvalidSeednodeConfig(`${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  const base = dirname(resolve(configPath));
  const at = (p: string) => (isAbsolute(p) ? p : resolve(base, p));
  return { ...parsed.data, dataDir: at(parsed.data.dataDir), keystoreDir: at(parsed.data.keystoreDir),
    ...(parsed.data.tls ? { tls: { certPath: at(parsed.data.tls.certPath), keyPath: at(parsed.data.tls.keyPath) } } : {}) };
}

export async function runSeednode(config: SeednodeRunConfig, env: { SAPPS_KS_PASS?: string | undefined }): Promise<Seednode> {
  if (!env.SAPPS_KS_PASS) throw new InvalidSeednodeConfig("set SAPPS_KS_PASS to the keystore passphrase");
  return startSeednode({
    seednodeId: config.seednodeId, dataDir: config.dataDir, keystoreDir: config.keystoreDir, passphrase: env.SAPPS_KS_PASS,
    createKeyIfMissing: config.createKeyIfMissing, network: config.network, ...(config.relay ? { relay: config.relay } : {}),
    ...(config.limits ? { limits: config.limits } : {}), ...(config.seats ? { seats: config.seats } : {}),
    statusAllow: config.statusAllow, ...(config.tls ? { tls: config.tls } : {}), ...(config.announceHost ? { announceHost: config.announceHost } : {}),
    ...(config.announceAddrs ? { announceAddrs: config.announceAddrs } : {}),
  });
}
