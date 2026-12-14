// Static checks on the installer sources (no build, no download).  pnpm.cmd -F @sapps/seednode run check:installer
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const iss = readFileSync(join(here, "seednode.iss"), "utf8");
const xml = readFileSync(join(here, "sapps-seednode.xml"), "utf8");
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
check(".iss uninstall stops and removes the service", /Parameters: "stop"[^\n]*\n[^\n]*Parameters: "uninstall"/.test(iss.slice(iss.indexOf("[UninstallRun]"))));
check(".iss uninstall removes the program folder and (after the question) the data folder", /\[UninstallDelete\][^\[]*\{app\}/.test(iss) && /DelTree\(DataRoot/.test(code));
check(".iss locks secrets and keys folders to SYSTEM and Administrators", /Restrict\(DataRoot \+ '\\secrets'\)/.test(code) && /Restrict\(DataRoot \+ '\\keys'\)/.test(code) && /S-1-5-18/.test(code) && /S-1-5-32-544/.test(code));
check("service XML restarts on failure", /<onfailure action="restart"/.test(xml));
check("service XML starts automatically", /<startmode>Automatic<\/startmode>/.test(xml));
check("service XML has no passphrase, no SAPPS_ variable, no <env>", !/pass/i.test(xml.replace(/--config[^<]*/, "")) && !/SAPPS_/.test(xml) && !/<env\b/.test(xml));
check(".iss Automatic = quick tunnel on a local ws listener; own address keeps announceAddrs", /"tunnel": \{"mode": "quick"\}/.test(code) && /tcp\/4100\/ws/.test(code) && /announceAddrs/.test(code));
check("build.mjs pins cloudflared with a SHA-256", /cloudflared: \{[^}]*sha256: "[0-9a-f]{64}"/.test(readFileSync(join(here, "build.mjs"), "utf8")));
check("config template sets no limit fields (safe defaults stay on)", !/"(limits|relay|seats|statusAllow)"/.test(tpl));
check("config template holds no passphrase", !/pass/i.test(tpl));
process.exit(results.every(Boolean) ? 0 : 1);
