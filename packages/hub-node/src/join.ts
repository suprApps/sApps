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
import { addJoinCode, JoinCodeError } from "@sapps/p2p-core";
import { HubRunConfigSchema, InvalidRunConfig } from "./run.js";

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
