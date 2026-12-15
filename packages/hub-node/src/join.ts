/**
 * Add a Seednode to a Hub's config from a join code: the code behind `pnpm -F @sapps/hub-node join`.
 *
 *   pnpm -F @sapps/hub-node join -- --config ./hub.config.json --code sapps-seed:1:...
 *
 * It adds the Seednode to `network.seednodeEndpoints`, and sets `seednode` (the seat-ACK Seednode) when the
 * config has none. Nothing is written unless the code is valid and the config is a valid Hub config.
 * Restart the Hub afterwards. The file is rewritten with 2-space indentation.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  addJoinCode, AddrRecordError, DEFAULT_DIRECTORY_PEERS, ConnectionCodeError, createEventBus, createNode, JoinCodeError, lookupAddrRecord, MAX_SEEDNODE_ENDPOINTS, parseConnectionCode,
  startNode, stopNode, type AddrRecord, type P2PCoreConfig,
} from "@sapps/p2p-core";
import { HubRunConfigSchema, InvalidRunConfig, type HubRunConfig } from "./run.js";

export type JoinResult = { added: boolean; host: string; did: string; seatSeednodeSet: boolean };

export function parseJoinArgs(argv: readonly string[]): { configPath: string; code: string } {
  const args = argv.filter((a) => a !== "--");
  const value = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    const v = i >= 0 ? args[i + 1] : undefined;
    return v && !v.startsWith("--") ? v : undefined;
  };
  const configPath = value("--config");
  const code = value("--code");
  if (!configPath || !code) throw new InvalidRunConfig("usage: join --config <path to hub config JSON> --code <join code>");
  return { configPath, code };
}

/** v2 only when the text is not a v1 `sapps-seed:1:...` code. */
export const isV2Code = (code: string): boolean => !/^\s*sapps-seed:/i.test(code);

/** Plain words for a failed lookup or a bad code. */
function lookupMessage(error: unknown): string {
  if (error instanceof ConnectionCodeError || error instanceof JoinCodeError) return error.message;
  if (error instanceof AddrRecordError) {
    const why: Record<string, string> = {
      unreachable: "No directory Seednode answered. Check this PC's internet, or add a directory Seednode address to this Hub config (directoryPeers).",
      not_found: "The directory has no address for this Seednode yet. Make sure the Seednode is running with internet, then try again in a minute.",
      bad_signature: "The address record for this code is forged or damaged, so it was refused.",
      expired: "The Seednode's address record has expired. Make sure the Seednode is running, then try again.",
      wrong_key: "The directory gave an address for a different Seednode than this code, so it was refused.",
      replay: "The directory gave an old address record, so it was refused.",
      bad_address: "The Seednode address is not a public web name, so it was refused.",
      not_yet_valid: "The address record is dated in the future. Check this PC's clock.",
      malformed: "The directory gave an answer this Hub cannot read.",
    };
    return why[error.code] ?? error.message;
  }
  return "The lookup failed.";
}

const dirsOf = (config: { directoryPeers?: readonly string[]; network?: { seednodeEndpoints: readonly string[] } | undefined }): string[] =>
  [...new Set([...(config.directoryPeers ?? []), ...(config.network?.seednodeEndpoints ?? [])])];

/** One short-lived client node (it listens on loopback only) asks the directory peers for the record of `did`. */
async function lookupRecord(network: P2PCoreConfig, did: string, directories: readonly string[], opts: { allowLocalAddrs?: boolean }): Promise<AddrRecord> {
  const node = await createNode({ ...network, listenAddrs: ["/ip4/127.0.0.1/tcp/0/ws"], bootstrapPeers: [], seednodeEndpoints: [] });
  try {
    await startNode(node, createEventBus());
    return await lookupAddrRecord(node, did, directories, opts.allowLocalAddrs ? { allowLocalAddrs: true } : {});
  } finally {
    await stopNode(node).catch(() => {});
  }
}

const withEndpoint = (endpoints: readonly string[], record: AddrRecord): string[] => [...endpoints.filter((e) => !e.includes(`/p2p/${record.peerId}`)), record.addrs[0]!];

/**
 * Join with a v2 connection code: look up the Seednode's signed address record, check it, and write the Seednode's
 * key (`joinedSeednodes`) and its current address to the config. The key is what stays; `refreshJoinedSeednodes` looks the
 * address up again at every Hub start. Nothing is written when the code, the lookup or the config is bad.
 */
export async function joinHubConfigV2(configPath: string, code: string, opts: { allowLocalAddrs?: boolean } = {}): Promise<JoinResult> {
  const parsed = (() => { try { return parseConnectionCode(code); } catch (error) { throw new InvalidRunConfig(lookupMessage(error)); } })();
  if (parsed.version !== 2) throw new InvalidRunConfig("that is a v1 join code");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    throw new InvalidRunConfig(`cannot read JSON from ${configPath}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new InvalidRunConfig(`${configPath} is not a Hub config`);
  const config = raw as Record<string, unknown> & { network?: P2PCoreConfig; directoryPeers?: string[]; joinedSeednodes?: string[] };
  if (typeof config.network !== "object" || config.network === null) throw new InvalidRunConfig("this Hub config has no network section, so it cannot use a Seednode");
  const joinedBefore = config.joinedSeednodes ?? [];
  if (!joinedBefore.includes(parsed.did) && joinedBefore.length >= MAX_SEEDNODE_ENDPOINTS) throw new InvalidRunConfig(`This Hub already uses ${MAX_SEEDNODE_ENDPOINTS} Seednodes. Remove one first.`);
  let record: AddrRecord;
  try {
    // The raw file is read here, so the schema default is applied by hand: no field = the shipped list, [] = none.
    const directoryPeers = Array.isArray(config.directoryPeers) ? config.directoryPeers : [...DEFAULT_DIRECTORY_PEERS];
    record = await lookupRecord(config.network, parsed.did, dirsOf({ directoryPeers, network: config.network }), opts);
  } catch (error) {
    throw new InvalidRunConfig(lookupMessage(error));
  }
  const next = {
    ...config,
    network: { ...config.network, seednodeEndpoints: withEndpoint(config.network.seednodeEndpoints, record) },
    joinedSeednodes: [...new Set([...joinedBefore, parsed.did])],
  } as Record<string, unknown>;
  const seatSeednodeSet = next.seednode === undefined;
  if (seatSeednodeSet) next.seednode = { did: parsed.did, addrs: [record.addrs[0]!] };
  const checked = HubRunConfigSchema.safeParse(next);
  if (!checked.success) {
    const issue = checked.error.issues[0]!;
    throw new InvalidRunConfig(`the config would not be valid after joining (${issue.path.join(".") || "(root)"}: ${issue.message}). Nothing was changed.`);
  }
  const tmp = `${configPath}.join.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(tmp, configPath);
  return { added: !joinedBefore.includes(parsed.did), host: /^\/dns[46]\/([^/]+)/.exec(record.addrs[0]!)?.[1] ?? record.peerId, did: parsed.did, seatSeednodeSet };
}

/**
 * At Hub start: for each joined Seednode ask the directory for its current address and use it, so a changed tunnel name
 * heals with no new code. A lookup that fails keeps the address stored in the config (the Hub still starts).
 * shortcut: this runs at start only; a Hub that stays up through an address change heals at its next start. Re-resolve in the
 * relay keeper (p2p-core relay.ts) when that matters (p2p-core `SeednodeLink` already does it for a dial).
 */
export async function refreshJoinedSeednodes(config: HubRunConfig, opts: { allowLocalAddrs?: boolean; onError?: (did: string, error: unknown) => void } = {}): Promise<HubRunConfig> {
  if (!config.network || config.joinedSeednodes.length === 0) return config;
  let endpoints = [...config.network.seednodeEndpoints];
  let seednode = config.seednode;
  for (const did of config.joinedSeednodes) {
    try {
      const record = await lookupRecord(config.network, did, dirsOf(config), opts);
      endpoints = withEndpoint(endpoints, record);
      if (seednode?.did === did) seednode = { did, addrs: [record.addrs[0]!] };
    } catch (error) {
      opts.onError?.(did, error);
    }
  }
  return { ...config, network: { ...config.network, seednodeEndpoints: endpoints }, ...(seednode ? { seednode } : {}) };
}

export function joinHubConfig(configPath: string, code: string): JoinResult {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    throw new InvalidRunConfig(`cannot read JSON from ${configPath}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new InvalidRunConfig(`${configPath} is not a Hub config`);
  const config = raw as Record<string, unknown>;
  const network = config.network;
  if (typeof network !== "object" || network === null) throw new InvalidRunConfig("this Hub config has no network section, so it cannot use a Seednode");
  let joined;
  try {
    const current = (network as { seednodeEndpoints?: unknown }).seednodeEndpoints;
    joined = addJoinCode(Array.isArray(current) ? (current as string[]) : [], code);
  } catch (error) {
    if (error instanceof JoinCodeError) throw new InvalidRunConfig(error.message);
    throw error;
  }
  const next = { ...config, network: { ...(network as object), seednodeEndpoints: joined.endpoints } } as Record<string, unknown>;
  const seatSeednodeSet = next.seednode === undefined;
  if (seatSeednodeSet) next.seednode = { did: joined.parsed.did, addrs: [joined.parsed.endpoint] };
  const checked = HubRunConfigSchema.safeParse(next);
  if (!checked.success) {
    const issue = checked.error.issues[0]!;
    throw new InvalidRunConfig(`the config would not be valid after joining (${issue.path.join(".") || "(root)"}: ${issue.message}). Nothing was changed.`);
  }
  if (joined.added || seatSeednodeSet) {
    const tmp = `${configPath}.join.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    renameSync(tmp, configPath);
  }
  return { added: joined.added, host: joined.parsed.host, did: joined.parsed.did, seatSeednodeSet };
}
