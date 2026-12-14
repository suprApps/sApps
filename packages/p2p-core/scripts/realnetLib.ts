// Helpers for scripts/realnet.ts: argument parsing, the JSON-line reporter, the key file and the Hub config.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { P2PCoreConfigSchema } from "../src/config.js";
import { generateKeyPair, keyPairSigner, type Signer } from "../src/identity/did.js";
import type { Report } from "./realnetFlow.js";

export class RealnetUsageError extends Error {
  constructor(detail: string) {
    super(`RealnetUsageError: ${detail}`);
    this.name = "RealnetUsageError";
  }
}

export type RealnetArgs = {
  mode: "hub" | "client" | "page" | "did" | "control";
  configPath: string | null;
  seed: string | null;
  hubDid: string | null;
  keyFile: string;
  relayOnly: boolean;
  requireWebrtc: boolean;
  turn: boolean;
  debugIce: boolean;
  seedTimeoutMs: number;
  signInTimeoutMs: number;
  webrtcTimeoutMs: number;
  port: number;
  /** control mode: the host agent (sapps-hostd) to command. */
  host: string | null;
  hostDid: string | null;
  service: string | null;
  action: "start" | "stop" | "restart";
  runs: number;
  /** A run passes when the service is healthy again within this many ms. */
  maxMs: number;
};

export const USAGE = [
  "usage: realnet.ts <mode> [flags]",
  "  hub    --config <hub json> [--key-file <path>] [--turn] [--debug-ice]",
  "  client --seed <seednode multiaddr ending /p2p/<id>> --hub-did <did:key> [--key-file <path>] [--relay-only] [--require-webrtc] [--turn] [--debug-ice]",
  "         [--seed-timeout-ms N] [--signin-timeout-ms N] [--webrtc-timeout-ms N]",
  "  control --seed <seednode multiaddr> --hub-did <did:key> --host-did <did:key of sapps-hostd> --service hub|seednode [--action restart|start|stop] [--runs 3] [--max-ms 30000] [--host <hostd multiaddr>] [--key-file <path>]",
  "  did    [--key-file <path>]        print this client's DID (add it to the Hub's clientAllow)",
  "  page   [--port N] [--turn]        serve the browser test page on 127.0.0.1 (put the tunnel in front of it)",
].join("\n");

const MODES = ["hub", "client", "page", "did", "control"] as const;
const VALUE_FLAGS = new Set(["--config", "--seed", "--hub-did", "--key-file", "--seed-timeout-ms", "--signin-timeout-ms", "--webrtc-timeout-ms", "--port", "--host", "--host-did", "--service", "--action", "--runs", "--max-ms"]);
const BOOL_FLAGS = new Set(["--relay-only", "--require-webrtc", "--turn", "--debug-ice"]);

/** Parse the command line (without node and the script name). Throws RealnetUsageError. */
export function parseRealnetArgs(argv: readonly string[]): RealnetArgs {
  const args = argv.filter((a) => a !== "--");
  const mode = args[0] as RealnetArgs["mode"] | undefined;
  if (!mode || !MODES.includes(mode)) throw new RealnetUsageError(`first argument must be one of ${MODES.join(", ")}\n${USAGE}`);
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (BOOL_FLAGS.has(a)) flags.add(a);
    else if (VALUE_FLAGS.has(a)) {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new RealnetUsageError(`${a} needs a value`);
      values.set(a, v);
    } else throw new RealnetUsageError(`unknown argument ${a}\n${USAGE}`);
  }
  const ms = (flag: string, fallback: number): number => {
    const raw = values.get(flag);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 100 || n > 600_000) throw new RealnetUsageError(`${flag} must be a whole number of ms between 100 and 600000`);
    return n;
  };
  const port = values.has("--port") ? Number(values.get("--port")) : 4300;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new RealnetUsageError("--port must be 1..65535");
  const relayOnly = flags.has("--relay-only");
  const out: RealnetArgs = {
    mode, configPath: values.get("--config") ?? null, seed: values.get("--seed") ?? null, hubDid: values.get("--hub-did") ?? null,
    keyFile: values.get("--key-file") ?? `.realnet/${mode === "hub" ? "hub" : mode === "control" ? "control" : "client"}.key.json`,
    relayOnly, requireWebrtc: relayOnly || flags.has("--require-webrtc"), turn: flags.has("--turn"), debugIce: flags.has("--debug-ice"),
    seedTimeoutMs: ms("--seed-timeout-ms", 20_000), signInTimeoutMs: ms("--signin-timeout-ms", 20_000), webrtcTimeoutMs: ms("--webrtc-timeout-ms", 30_000), port,
    host: values.get("--host") ?? null, hostDid: values.get("--host-did") ?? null, service: values.get("--service") ?? null,
    action: (values.get("--action") ?? "restart") as RealnetArgs["action"], runs: Number(values.get("--runs") ?? 3), maxMs: ms("--max-ms", 30_000),
  };
  if (mode === "hub" && !out.configPath) throw new RealnetUsageError("hub needs --config <path>");
  if (mode === "client") {
    if (!out.seed || !out.hubDid) throw new RealnetUsageError("client needs --seed and --hub-did");
    if (!out.hubDid.startsWith("did:key:")) throw new RealnetUsageError("--hub-did must be a did:key");
  }
  if (mode === "control") {
    if (!out.seed || !out.hubDid || !out.hostDid || !out.service) throw new RealnetUsageError("control needs --seed, --hub-did, --host-did and --service");
    if (!out.hubDid.startsWith("did:key:") || !out.hostDid.startsWith("did:key:")) throw new RealnetUsageError("--hub-did and --host-did must be did:key");
    if (!["hub", "seednode"].includes(out.service)) throw new RealnetUsageError("--service must be hub or seednode");
    if (!["start", "stop", "restart"].includes(out.action)) throw new RealnetUsageError("--action must be start, stop or restart");
    if (!Number.isInteger(out.runs) || out.runs < 1 || out.runs > 20) throw new RealnetUsageError("--runs must be 1..20");
    if (!/\/p2p\/[^/]+$/.test(out.seed) || (out.host !== null && !/\/p2p\/[^/]+$/.test(out.host))) throw new RealnetUsageError("--seed and --host must end in /p2p/<id>");
  }
  return out;
}

const SECRET_KEY = /credential|token|secret|password|username|privatekey/i;

/**
 * One JSON object per line: `{"stage":"...","t":<ms since start>, ...data}`. Any field whose name looks like a
 * secret is dropped, so credentials cannot reach the output by accident.
 */
export function makeReporter(write: (line: string) => void, now: () => number = Date.now): { report: Report; elapsed: () => number } {
  const t0 = now();
  const report: Report = (stage, data = {}) => {
    const clean = Object.fromEntries(Object.entries(data).filter(([k, v]) => !SECRET_KEY.test(k) && v !== undefined));
    write(JSON.stringify({ stage, t: now() - t0, ...clean }));
  };
  return { report, elapsed: () => now() - t0 };
}

/** The last line of a run. */
export function reportFinal(report: Report, elapsed: () => number, pass: boolean, reason?: string): void {
  report("final", { pass, totalMs: elapsed(), ...(reason ? { reason } : {}) });
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));

/** Read the key file, or make it on the first run. An existing file is never overwritten. The file holds a private key: it is gitignored. */
export function loadOrCreateKeyFile(path: string): { signer: Signer; created: boolean } {
  if (existsSync(path)) {
    let raw: { privateKey?: unknown; publicKey?: unknown };
    try {
      raw = JSON.parse(readFileSync(path, "utf8")) as typeof raw;
    } catch {
      throw new RealnetUsageError(`cannot read the key file ${path}`);
    }
    if (typeof raw.privateKey !== "string" || typeof raw.publicKey !== "string" || !/^[0-9a-f]{64}$/.test(raw.privateKey) || !/^[0-9a-f]{64}$/.test(raw.publicKey)) {
      throw new RealnetUsageError(`the key file ${path} is not a realnet key file`);
    }
    return { signer: keyPairSigner({ privateKey: unhex(raw.privateKey), publicKey: unhex(raw.publicKey) }), created: false };
  }
  const kp = generateKeyPair();
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, JSON.stringify({ privateKey: hex(kp.privateKey), publicKey: hex(kp.publicKey) }), { flag: "wx", mode: 0o600 });
  return { signer: keyPairSigner(kp), created: true };
}

export const HubRealnetConfigSchema = z.strictObject({
  /** libp2p settings. `seednodeEndpoints` holds the Seednode's wss address (ending /p2p/<id>). */
  network: P2PCoreConfigSchema.refine((n) => n.seednodeEndpoints.length > 0, { message: "network.seednodeEndpoints needs the Seednode address" }),
  /** Client DIDs that may sign in. */
  clientAllow: z.array(z.string().startsWith("did:key:").max(200)).max(100).default([]),
  /** Ping the Seednode this often so a proxy does not close the idle WebSocket. 0 turns it off. */
  keepaliveMs: z.number().int().min(0).max(600_000).default(25_000),
  /** How often the Hub checks it still holds its Seednode slot. A short value gets the slot back fast after a Seednode restart. */
  relayCheckMs: z.number().int().min(1_000).max(60_000).default(5_000),
});
export type HubRealnetConfig = z.infer<typeof HubRealnetConfigSchema>;

export function loadHubRealnetConfig(path: string): HubRealnetConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new RealnetUsageError(`cannot read JSON from ${path}`);
  }
  const parsed = HubRealnetConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new RealnetUsageError(`${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  return parsed.data;
}

/** Resolve a path given on the command line against the current directory. */
export const abs = (p: string): string => (isAbsolute(p) ? p : resolve(process.cwd(), p));
