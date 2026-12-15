// Static checks on the installer sources (no build, no download).  pnpm.cmd -F @sapps/seednode run check:installer
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const iss = readFileSync(join(here, "seednode.iss"), "utf8");
const xml = readFileSync(join(here, "sapps-seednode.xml"), "utf8");
const txml = readFileSync(join(here, "sapps-seednode-tunnel.xml"), "utf8");
const build = readFileSync(join(here, "build.mjs"), "utf8");
const tpl = readFileSync(join(here, "seednode.config.template.json"), "utf8");
const code = iss.slice(iss.indexOf("[Code]"));
const results = [];
const check = (name, ok) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); };

const pages = code.match(/:=\s*Create(InputQueryPage|InputOptionPage|CustomPage|InputDirPage|InputFilePage)\(/g) ?? [];
check(`.iss creates exactly 3 input pages (found ${pages.length})`, pages.length === 3);
check(".iss turns the folder page off (no 4th question)", /^DisableDirPage=yes/m.test(iss));
check(".iss passphrase fields are password fields and typed twice", /PassPage\.Add\('Passphrase:', True\)/.test(code) && /PassPage\.Add\('Type it again:', True\)/.test(code));
check(".iss clears the passphrase variable after use", /finally[\s\S]*SetEnvironmentVariableW\('SAPPS_NEW_PASS', ''\)/.test(code));
check(".iss never logs and never puts the passphrase on a command line", !/Log\(/.test(code) && !/Values\[0\][^;]*Params/.test(code) && !/Params[^;]*PassPage/.test(code));
const un = iss.slice(iss.indexOf("[UninstallRun]"), iss.indexOf("[UninstallDelete]"));
check(".iss uninstall stops and removes both services", ["sapps-seednode.exe", "sapps-seednode-tunnel.exe"].every((e) => new RegExp(`${e}"; Parameters: "stop"`).test(un) && new RegExp(`${e}"; Parameters: "uninstall"`).test(un)));
check(".iss installs and starts both services", /Exec\(Tun, .stop./.test(code) && /RunOrFail\(Tun, .install./.test(code) && /Exec\(Tun, .start./.test(code) && /RunOrFail\(Svc, .install./.test(code) && /Exec\(Svc, .start./.test(code));
check(".iss upgrade moves a 0.1.0 child tunnel to the service", /MoveTunnelToService/.test(code) && /PrepareToInstall/.test(code));
const delays = (x) => [...x.matchAll(/<onfailure action="restart" delay="([^"]+)"/g)].map((m) => m[1]);
for (const [name, x] of [["node", xml], ["tunnel", txml]]) {
  const d = delays(x);
  check(`${name} service XML: first restarts are quick, later ones longer`, name === "tunnel" ? d.length >= 13 && d.slice(0, 12).every((v) => parseInt(v) <= 3) && parseInt(d[12]) >= 30 : d.length >= 4 && d.slice(0, 3).every((v) => v === "2 sec") && parseInt(d[3]) > 2);
  check(`${name} service XML: no delayed start, starts after DNS and network services`, !/delayedAutoStart/.test(x) && /<depend>Dnscache<\/depend>/.test(x) && /<depend>NlaSvc<\/depend>/.test(x));
  check(`${name} service XML starts automatically, has no secret, no <env>`, /<startmode>Automatic<\/startmode>/.test(x) && !/pass|SAPPS_|<env\b/i.test(x.replace(/--config[^<]*/, "")));
}
check("tunnel XML: own id, fixed metrics port on 127.0.0.1, forwards to the Seednode port 4100", /<id>sapps-seednode-tunnel<\/id>/.test(txml) && /--metrics 127\.0\.0\.1:4198/.test(txml) && /--url http:\/\/127\.0\.0\.1:4100/.test(txml));
check("tunnel service uses our own cloudflared settings file", /--config "%BASE%\\cloudflared-quick\.yml"/.test(txml));
check("build.mjs stages the second WinSW copy, its XML and cloudflared settings", /sapps-seednode-tunnel\.exe/.test(build) && /sapps-seednode-tunnel\.xml/.test(build) && /cloudflared-quick\.yml/.test(build));
check(".iss config points the Seednode at the same metrics port and service", /"metricsPort": 4198/.test(code) && /"serviceName": "sapps-seednode-tunnel"/.test(code));
check(".iss shows the connection code file at the end (and clears the old one first)", /connection-code\.txt/.test(code) && /Description: "Show my connection code"/.test(iss) && /DeleteFile\(CodeFilePath\)/.test(code));
check(".iss uninstall removes the program folder and (after the question) the data folder", /\[UninstallDelete\][^\[]*\{app\}/.test(iss) && /DelTree\(DataRoot/.test(code));
check(".iss locks secrets and keys folders to SYSTEM and Administrators", /Restrict\(DataRoot \+ '\\secrets'\)/.test(code) && /Restrict\(DataRoot \+ '\\keys'\)/.test(code) && /S-1-5-18/.test(code) && /S-1-5-32-544/.test(code));
check(".iss Automatic = quick tunnel (own service) on a local ws listener; own address keeps announceAddrs", /TunnelJson/.test(code) && /"mode": "service"/.test(code) && /tcp\/4100\/ws/.test(code) && /announceAddrs/.test(code));
check("build.mjs pins cloudflared with a SHA-256", /cloudflared: \{[^}]*sha256: "[0-9a-f]{64}"/.test(readFileSync(join(here, "build.mjs"), "utf8")));
check("config template sets no limit fields (safe defaults stay on)", !/"(limits|relay|seats|statusAllow)"/.test(tpl));
check("config template holds no passphrase", !/pass/i.test(tpl));
check(".iss has the Start menu shortcut 'Is my Seednode working' and offers it on the finish page", /Name: "\{commonprograms\}\\sApps Seednode\\Is my Seednode working"/.test(iss) && /Filename: "\{app\}\\open-status\.cmd"; Description: "Check that my Seednode is working"; Flags: postinstall/.test(iss));
check("open-status.cmd tries the live page first, then the saved file; no PowerShell", /127\.0\.0\.1:4199\/health/.test(readFileSync(join(here, "open-status.cmd"), "utf8")) && /status\\status\.html/.test(readFileSync(join(here, "open-status.cmd"), "utf8")) && !/powershell/i.test(readFileSync(join(here, "open-status.cmd"), "utf8").replace(/^rem .*$/gim, "")));
check("build.mjs stages open-status.cmd", /open-status\.cmd/.test(build));
check(".iss asks for the passphrase again (only) when the service says the saved one is wrong", /SavedPassphraseIsWrong/.test(code) && /\(PageID = PassPage\.ID\) and not NeedPass/.test(code) && /\(not IsUpgrade\) or NeedPass/.test(code));
check(".iss shortcut and file names use no character Windows forbids (\\ / : * ? \" < > |) in the last part", [...iss.matchAll(/^Name: "([^"]+)"/gm)].every((m) => !/[\/:*?<>|]/.test(m[1].split("\\").pop())));
// Own address (advanced). The .iss rules are Pascal and cannot run here, so this is a copy of them, run against a table, plus a check that every message is in the .iss word for word.
const OWN_MSG = {
  empty: "Type your address the way it was given to you, for example /dns4/seed.example.com/tcp/443/tls/ws",
  dns: "The address must start with /dns4/ followed by a name such as seed.example.com. A number address (IP) does not work.",
  p2p: "Remove the /p2p/ part and everything after it. Your Seednode adds its own ID.",
  name: "The name in your address must be a public name, such as seed.example.com. Names like localhost, .local and number addresses do not work.",
  tcp: "After the name, the address needs /tcp/ and a port number, for example /dns4/seed.example.com/tcp/443/tls/ws",
  port: "The port number must be between 1 and 65535. Most addresses use 443.",
  ws: "The address must end in /tls/ws (the secure kind). A plain /ws address does not work.",
  plain: "A plain TCP address does not work yet. Use an address that ends in /tls/ws, given by your tunnel or proxy.",
  end: "The address must end in /tls/ws, for example /dns4/seed.example.com/tcp/443/tls/ws",
};
const PUBLIC_HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const PRIVATE_TLD = /\.(local|localhost|localdomain|internal|intranet|lan|home|corp|private|invalid|example|test|arpa)$/;
const ownAddress = (raw) => {
  const s = raw.trim().toLowerCase();
  if (s === "" || s.length > 300 || !/^[a-z0-9/._:-]+$/.test(s)) return OWN_MSG.empty;
  if (!/^\/dns[46]\//.test(s)) return OWN_MSG.dns;
  if (s.includes("/p2p/")) return OWN_MSG.p2p;
  const [host, ...rest] = s.slice(6).split("/");
  if (!PUBLIC_HOST.test(host) || PRIVATE_TLD.test(host)) return OWN_MSG.name;
  if (rest[0] !== "tcp") return OWN_MSG.tcp;
  if (!/^\d{1,5}$/.test(rest[1] ?? "") || Number(rest[1]) < 1 || Number(rest[1]) > 65535) return OWN_MSG.port;
  const end = rest.length > 2 ? "/" + rest.slice(2).join("/") : "";
  return end === "/tls/ws" ? "" : end === "/ws" ? OWN_MSG.ws : end === "" ? OWN_MSG.plain : OWN_MSG.end;
};
const OWN_TABLE = [
  ["/dns4/seed.daup.co.za/tcp/443/tls/ws", ""], ["/dns6/seed.example.com/tcp/8443/tls/ws", ""], ["  /DNS4/Seed.Daup.co.za/tcp/443/tls/ws ", ""],
  ["", "empty"], ["seed.example.com", "dns"], ["/ip4/1.2.3.4/tcp/443/tls/ws", "dns"],
  ["/dns4/seed.daup.co.za/tcp/443/tls/ws/p2p/12D3KooWabc", "p2p"],
  ["/dns4/1.2.3.4/tcp/443/tls/ws", "name"], ["/dns4/localhost/tcp/443/tls/ws", "name"], ["/dns4/nas.local/tcp/443/tls/ws", "name"], ["/dns4/seed.example/tcp/443/tls/ws", "name"], ["/dns4/seed/tcp/443/tls/ws", "name"], ["/dns4/-a.example.com/tcp/443/tls/ws", "name"],
  ["/dns4/seed.daup.co.za/udp/443/tls/ws", "tcp"], ["/dns4/seed.daup.co.za", "tcp"],
  ["/dns4/seed.daup.co.za/tcp/0/tls/ws", "port"], ["/dns4/seed.daup.co.za/tcp/65536/tls/ws", "port"], ["/dns4/seed.daup.co.za/tcp/abc/tls/ws", "port"], ["/dns4/seed.daup.co.za/tcp//tls/ws", "port"],
  ["/dns4/seed.daup.co.za/tcp/443/ws", "ws"], ["/dns4/seed.daup.co.za/tcp/443", "plain"], ["/dns4/seed.daup.co.za/tcp/443/wss", "end"], ["/dns4/seed.daup.co.za/tcp/443/tls/ws/x", "end"],
];
check(`own address rules: ${OWN_TABLE.length} cases give the expected message (accept 3, refuse the rest)`, OWN_TABLE.every(([a, want]) => ownAddress(a) === (want === "" ? "" : OWN_MSG[want])));
check(".iss has every own-address message word for word", Object.values(OWN_MSG).every((m) => code.includes(`'${m}'`)));
check(".iss own address: checked on Next, written lower-case, never a plain-TCP 0.0.0.0 listener", /CheckOwnAddress\(OwnAddressText\) <> ''/.test(code) && /Lowercase\(Trim\(OwnEdit\.Text\)\)/.test(code) && !/Listen := '\/ip4\/0\.0\.0\.0/.test(code));
check(".iss own address listens on 127.0.0.1:4100/ws (a tunnel or proxy on this PC forwards to it)", /RadioOwn\.Checked then[\s\S]*?Listen := '\/ip4\/127\.0\.0\.1\/tcp\/4100\/ws';[\s\S]*?announceAddrs[\s\S]*?else/.test(code));
check(".iss own address page says where to point the tunnel or proxy, and that no router port is needed", /point your tunnel or proxy at http:\/\/127\.0\.0\.1:4100/.test(code) && /No router port and no firewall change is needed/.test(code));
check(".iss upgrade rewrites an old plain-TCP own-address config (announceAddrs + 0.0.0.0:4100) to the ws listener, before the services start", /procedure MoveOwnAddressToWs/.test(code) && /Pos\('"announceAddrs"', Text\) > 0/.test(code) && /'"\/ip4\/0\.0\.0\.0\/tcp\/4100"', '"\/ip4\/127\.0\.0\.1\/tcp\/4100\/ws"'/.test(code) && /MoveOwnAddressToWs;\s*end;/.test(code));
process.exit(results.every(Boolean) ? 0 : 1);
