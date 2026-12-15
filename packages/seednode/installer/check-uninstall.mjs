// Static check that "Remove" leaves nothing behind (reads seednode.iss and the service files; builds nothing).
//   pnpm.cmd -F @sapps/seednode run check:uninstall
// Then do the by-hand list at the end on a real PC: a static check cannot see what Windows really did.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(join(here, f), "utf8");
const iss = read("seednode.iss");
const everything = [iss, read("sapps-seednode.xml"), read("sapps-seednode-tunnel.xml"), read("open-status.cmd"), read("build.mjs")].join("\n");
const section = (name, next) => { const a = iss.indexOf(`[${name}]`); const b = next ? iss.indexOf(`[${next}]`, a) : iss.length; return a < 0 ? "" : iss.slice(a, b < 0 ? iss.length : b); };
const run = section("UninstallRun", "UninstallDelete");
const del = section("UninstallDelete", "Code");
const icons = section("Icons", "Run");
const code = iss.slice(iss.indexOf("[Code]"));
const results = [];
const check = (name, ok) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); };

for (const exe of ["sapps-seednode.exe", "sapps-seednode-tunnel.exe"]) {
  check(`uninstall stops the service ${exe}`, new RegExp(`${exe}"; Parameters: "stop"`).test(run));
  check(`uninstall deletes the service ${exe}`, new RegExp(`${exe}"; Parameters: "uninstall"`).test(run));
}
const stopAt = (s) => run.indexOf(`"${s}"`);
check("services are stopped before they are deleted", stopAt("stop") >= 0 && run.lastIndexOf('Parameters: "stop"') < run.indexOf('Parameters: "uninstall"'));
check("Program Files folder is deleted", /Type: filesandordirs; Name: "\{app\}"/.test(del));
check("status pages and logs are always deleted (they would show an old answer)", /Name: "\{commonappdata\}\\sApps\\Seednode\\status"/.test(del) && /Name: "\{commonappdata\}\\sApps\\Seednode\\logs"/.test(del));
check("the tunnel's own settings and pid file in the data folder are deleted", /cloudflared-quick\.yml/.test(del) && /cloudflared\.pid/.test(del));
check("'No, remove everything' deletes C:\\ProgramData\\sApps\\Seednode and the empty sApps folder", /DelTree\(DataRoot, True, True, True\)/.test(code) && /RemoveDir\(ExpandConstant\('\{commonappdata\}\\sApps'\)\)/.test(code));
check("silent uninstall keeps the key unless /PURGE=1 is given", /UninstallSilent[\s\S]*\{param:PURGE\|0\}'\) = '1'/.test(code));
check("the question is plain: keep key and settings? Yes is the default and keeps them", /Do you want to keep your Seednode''s key and settings\?/.test(code) && /MB_DEFBUTTON1\) = IDNO/.test(code));
check("the question has no scary words", !/(gone for good|cannot be undone|destroy|danger|warning)/i.test(code.slice(code.indexOf("function InitializeUninstall"))));
check("Start menu shortcuts are made with [Icons] (Windows removes them with the program)", /\{commonprograms\}\\sApps Seednode\\Is my Seednode working\?/.test(icons) && /\{uninstallexe\}/.test(icons));
check("the shortcut runs a .cmd, not a PowerShell script", /open-status\.cmd/.test(icons) && !/powershell|\.ps1/i.test(icons));
check("the installer makes no registry keys of its own", !/^\[Registry\]/m.test(iss));
check("the installer makes no scheduled tasks", !/schtasks|\[Tasks\]|Register-ScheduledTask/i.test(everything.replace(/^\[Tasks\]\s*$/m, "")));
check("the installer makes no firewall rules", !/netsh|New-NetFirewallRule|advfirewall/i.test(everything));
check("the installer changes no environment variable that stays (the passphrase variable is set for one child and cleared)", !/\[Registry\][\s\S]*Environment/i.test(iss) && /SetEnvironmentVariableW\('SAPPS_NEW_PASS', ''\)/.test(code));
check("no PowerShell execution-policy change anywhere", !/ExecutionPolicy|scriptblock/i.test(everything));

console.log(`
By hand, on the test laptop, after Remove (answer "No" to keep-the-key to test the full clean-up):
  1. Win+R, services.msc: no "sApps Seednode" and no "sApps Seednode tunnel" (sapps-seednode, sapps-seednode-tunnel).     sc.exe query sapps-seednode  ->  error 1060
  2. File Explorer: C:\\Program Files\\sApps Seednode does not exist.
  3. File Explorer: C:\\ProgramData\\sApps does not exist (with "Yes, keep my key": only config, data, keys, secrets remain under C:\\ProgramData\\sApps\\Seednode; status and logs are gone).
  4. Start menu: no "sApps Seednode" folder, no "Is my Seednode working?".
  5. Task Manager > Details: no node.exe or cloudflared.exe from the sApps folder.
  6. Settings > Apps: sApps Seednode is not listed.
  7. netstat -ano | findstr "4100 4198 4199": nothing is listening.
  8. Install again after "Yes, keep my key": no questions are asked and the connection code is the same as before.
`);
process.exit(results.every(Boolean) ? 0 : 1);
