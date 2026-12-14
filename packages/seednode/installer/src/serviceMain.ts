// Entry of the installed Seednode: the one file the Windows service runs (bundled to app\seednode.mjs).
//   node.exe seednode.mjs --config <config.json> [--pass-file <dpapi file>]     run the Seednode (the service does this)
//   node.exe seednode.mjs --store-passphrase <dpapi file>                         setup only: SAPPS_NEW_PASS -> DPAPI file
// The passphrase is read from the DPAPI file inside this process. It is never in the service XML, an argument, or the environment of the service.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";
import { NodeLimitsSchema, RelayLimitsSchema } from "@sapps/p2p-core";
import { readPassphrase } from "../../scripts/seednodeLaunch.js";
import { loadSeednodeConfig, runSeednode } from "../../src/run.js";
import { SeatLimitsSchema } from "../../src/registry.js";

const PROTECT_COMMAND =
  "Add-Type -AssemblyName System.Security; $p=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($p,$null,[Security.Cryptography.DataProtectionScope]::LocalMachine)))";

function argOf(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return v && !v.startsWith("--") ? v : undefined;
}

/** Protect `pass` with DPAPI (machine scope) and write it to `file`. The passphrase goes to PowerShell on stdin, never on a command line. */
export function storePassphrase(pass: string, file: string, systemRoot = process.env.SystemRoot ?? "C:\\Windows"): void {
  if (pass.length < 8) throw new Error("the passphrase must have at least 8 characters");
  const ps = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  let b64: string;
  try {
    b64 = execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", PROTECT_COMMAND], {
      shell: false, windowsHide: true, encoding: "utf8", timeout: 20_000,
      input: Buffer.from(pass, "utf8").toString("base64"), stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    throw new Error("cannot protect the passphrase with Windows"); // never include the tool's output
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, Buffer.from(b64.trim(), "base64"), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* ACLs on Windows come from the folder */ }
}

/** One line that says the abuse limits are on: the Seednode takes safe defaults for every field the config leaves out. */
export function limitsSummary(limits: unknown, relay: unknown, seats: unknown): string {
  const n = NodeLimitsSchema.parse(limits ?? {});
  const r = RelayLimitsSchema.parse(relay ?? {});
  const s = SeatLimitsSchema.parse(seats ?? {});
  return `limits: on (connections ${n.maxConnections}, per peer ${n.maxConnectionsPerPeer}, relay slots ${r.maxReservations}, relay bytes ${r.dataLimitBytes}, seats per Hub ${s.maxSeatsPerHub})`;
}

async function main(): Promise<void> {
  const store = argOf("--store-passphrase");
  if (store) {
    const pass = process.env.SAPPS_NEW_PASS;
    delete process.env.SAPPS_NEW_PASS;
    if (!pass) throw new Error("no passphrase was given to store");
    storePassphrase(pass, store);
    process.stdout.write("passphrase stored\n");
    return;
  }
  const configPath = argOf("--config");
  if (!configPath) throw new Error("usage: seednode.mjs --config <config.json> [--pass-file <file>]");
  const passFile = argOf("--pass-file") ?? join(dirname(dirname(resolve(configPath))), "secrets", "seednode.pass.dpapi");
  if (!existsSync(passFile)) throw new Error(`the stored passphrase is missing: ${passFile}`);
  const config = loadSeednodeConfig(configPath);
  const pass = readPassphrase(passFile);
  // cloudflared.exe sits next to node.exe. Each new public address (it changes on every tunnel start) is written to the service log.
  const seed = await runSeednode(config, { SAPPS_KS_PASS: pass }, {
    cloudflaredPath: join(dirname(process.execPath), "cloudflared.exe"),
    pidFile: join(config.dataDir, "cloudflared.pid"),
    onAddrsChange: (addrs) => process.stdout.write(`public address: ${JSON.stringify(addrs)}\n`),
  });
  process.stdout.write(
    `sApps Seednode started: ${seed.did}\n` +
      `${limitsSummary(config.limits, config.relay, config.seats)}\n` +
      `addresses: ${JSON.stringify(seed.addrs)}\n`
  );
  const stop = () => { void seed.stop().then(() => process.exit(0), () => process.exit(1)); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
