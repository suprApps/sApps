// sapps-hostd: the host agent. Run as a service next to the Hub and the Seednode (see packages/seednode/deploy/windows/SERVICES.md).
//   pnpm.cmd exec tsx scripts/hostd.ts --config C:\sapps-realnet\hostd.json
//   pnpm.cmd exec tsx scripts/hostd.ts did --config C:\sapps-realnet\hostd.json     print this agent's DID, then exit
// Output is one JSON object per line. Keys, audit file and config paths in the config are relative to the config file.
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { publicKeyToDID } from "../src/identity/did.js";
import { HostdConfigSchema, startHostd, type HostdConfig } from "../src/host/hostd.js";
import { loadOrCreateKeyFile, makeReporter, RealnetUsageError } from "./realnetLib.js";

export function loadHostdConfig(path: string): HostdConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new RealnetUsageError(`cannot read JSON from ${path}`);
  }
  const parsed = HostdConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new RealnetUsageError(`${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  const at = (p: string) => (isAbsolute(p) ? p : resolve(dirname(resolve(path)), p));
  return { ...parsed.data, auditFile: at(parsed.data.auditFile), keyFile: at(parsed.data.keyFile) };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const didOnly = argv[0] === "did";
  const i = argv.indexOf("--config");
  const path = i >= 0 ? argv[i + 1] : undefined;
  if (!path || path.startsWith("--")) throw new RealnetUsageError("usage: hostd.ts [did] --config <path to hostd JSON>");
  const config = loadHostdConfig(path);
  const { signer } = loadOrCreateKeyFile(config.keyFile);
  const out = (line: string) => process.stdout.write(`${line}\n`);
  const { report } = makeReporter(out);
  if (didOnly) {
    out(JSON.stringify({ stage: "did", did: publicKeyToDID(signer.publicKey) }));
    return 0;
  }
  report("start", { mode: "hostd", node: process.version, platform: process.platform, services: Object.keys(config.services) });
  const hostd = await startHostd(config, { signer, report });
  await new Promise<void>((resolveStop) => {
    process.once("SIGINT", resolveStop);
    process.once("SIGTERM", resolveStop);
  });
  await hostd.stop();
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`${error instanceof RealnetUsageError ? "" : "unexpected error: "}${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  },
);
