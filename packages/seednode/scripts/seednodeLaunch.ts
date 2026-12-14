// Launcher for the sapps-seednode Windows service. Not part of the control path.
//   node --import tsx scripts/seednodeLaunch.ts --pass-file C:\sapps-realnet\secrets\seednode.pass.dpapi --config C:\sapps-realnet\seednode.json
// It reads the DPAPI-protected passphrase, hands it to the Seednode child as SAPPS_KS_PASS (the child only), and never prints it.
// No .ps1 file runs: `powershell.exe -Command` is not subject to the script execution policy, and the policy is left as the owner set it.
import { execFileSync, spawn } from "node:child_process";
import { win32 } from "node:path";
import { pathToFileURL } from "node:url";

/** Fixed text. The file path goes in through the environment, never into this string. Output is base64, so no quoting problems. */
export const UNPROTECT_COMMAND =
  "Add-Type -AssemblyName System.Security; [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($env:SAPPS_PASS_FILE),$null,[Security.Cryptography.DataProtectionScope]::LocalMachine)))";

export type RunPowershell = (file: string, args: string[], env: NodeJS.ProcessEnv) => string;
const realRun: RunPowershell = (file, args, env) => execFileSync(file, args, { shell: false, windowsHide: true, env, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });

export function readPassphrase(passFile: string, run: RunPowershell = realRun, systemRoot = process.env.SystemRoot ?? "C:\\Windows"): string {
  const ps = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  let b64: string;
  try {
    b64 = run(ps, ["-NoProfile", "-NonInteractive", "-Command", UNPROTECT_COMMAND], { ...process.env, SAPPS_PASS_FILE: passFile });
  } catch {
    throw new Error(`cannot unprotect ${passFile} (wrong machine, or the file is missing)`); // never include the tool's output
  }
  const pass = Buffer.from(b64.trim(), "base64").toString("utf8");
  if (!pass) throw new Error(`${passFile} holds an empty passphrase`);
  return pass;
}

function argOf(name: string): string {
  const i = process.argv.indexOf(name);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (!v || v.startsWith("--")) throw new Error(`usage: seednodeLaunch.ts --pass-file <dpapi file> --config <seednode.json>`);
  return v;
}

function main(): void {
  const passFile = argOf("--pass-file");
  const config = argOf("--config");
  const pass = readPassphrase(passFile);
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--config", config], {
    shell: false, stdio: "inherit", windowsHide: true, env: { ...process.env, SAPPS_KS_PASS: pass },
  });
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => child.kill(sig));
  child.on("exit", (code) => process.exit(code ?? 1));
  child.on("error", (e) => { process.stderr.write(`cannot start the Seednode: ${e.message}\n`); process.exit(1); });
}

// The basename test keeps this from running when the file is bundled into the installer entry (there import.meta.url is the bundle).
if (process.argv[1] && /seednodeLaunch\.[tj]s$/.test(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
