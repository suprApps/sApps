// Smoke test of the staged installer contents. Installs nothing: it runs staging\node.exe + app\seednode.mjs with a temp config, key store and DPAPI file.
//   pnpm.cmd -F @sapps/seednode run smoke:installer      (run build:installer -- --stage-only first)
// Checks: stores the passphrase, starts, listens on 127.0.0.1, prints its DID, limits are on, same DID after a restart,
// a wrong passphrase refuses to start, and a canary passphrase is found in no file and no output.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const staging = join(here, "staging");
const node = join(staging, "node.exe");
const entry = join(staging, "app", "seednode.mjs");
if (!existsSync(node) || !existsSync(entry)) throw new Error("staging is empty: run build:installer -- --stage-only first");

for (const f of ["sapps-seednode.exe", "sapps-seednode.xml", "sapps-seednode-tunnel.exe", "sapps-seednode-tunnel.xml", "cloudflared.exe", "cloudflared-quick.yml"]) {
  if (!existsSync(join(staging, f))) throw new Error(`staging misses ${f}: run build:installer -- --stage-only first`);
}

const root = mkdtempSync(join(tmpdir(), "sapps-smoke-"));
const canary = `CANARY-${randomBytes(9).toString("hex")}-pass`;
const wrong = `WRONGCANARY-${randomBytes(9).toString("hex")}-x`;
const captured = [];
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`); };

const envBase = { ...process.env };
for (const k of Object.keys(envBase)) if (k.startsWith("SAPPS_")) delete envBase[k];

function run(args, env = {}, { until, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(node, [entry, ...args], { shell: false, windowsHide: true, env: { ...envBase, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let done = false;
    const finish = (code) => { if (done) return; done = true; clearTimeout(timer); resolve({ child, out, code }); };
    const onData = (d) => { out += d; captured.push(String(d)); if (until && until.test(out)) finish(null); };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => finish(code));
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
  });
}

const stop = (child) => new Promise((resolve) => { if (child.exitCode !== null) return resolve(); child.once("exit", () => resolve()); child.kill(); });
const tcpOpen = (port) => new Promise((resolve) => { const s = connect({ host: "127.0.0.1", port }, () => { s.destroy(); resolve(true); }); s.on("error", () => resolve(false)); });

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p); else yield p;
  }
}

function makeConfig(name, listen) {
  const dir = join(root, name);
  for (const d of ["config", "data", "keys", "secrets", "logs"]) mkdirSync(join(dir, d), { recursive: true });
  const slash = (p) => p.replaceAll("\\", "/");
  const tpl = readFileSync(join(staging, "app", "seednode.config.template.json"), "utf8")
    .replaceAll("{{NAME}}", "smoke-seednode").replaceAll("{{EXTRA}}", "")
    .replaceAll("{{DATA_DIR}}", slash(join(dir, "data"))).replaceAll("{{KEYS_DIR}}", slash(join(dir, "keys"))).replaceAll("{{LISTEN}}", listen);
  JSON.parse(tpl); // must be valid JSON
  const config = join(dir, "config", "seednode.json");
  writeFileSync(config, tpl);
  return { dir, config, pass: join(dir, "secrets", "seednode.pass.dpapi") };
}

try {
  const a = makeConfig("a", "/ip4/127.0.0.1/tcp/0");

  const stored = await run(["--store-passphrase", a.pass], { SAPPS_NEW_PASS: canary });
  check("passphrase stored with DPAPI", stored.code === 0 && existsSync(a.pass), stored.out);
  check("stored file is not the clear passphrase", !readFileSync(a.pass).includes(Buffer.from(canary)));

  const first = await run(["--config", a.config], {}, { until: /Press|addresses: .*\n/ });
  const did1 = /started: (did:key:\S+)/.exec(first.out)?.[1];
  check("starts and reports its DID", Boolean(did1), first.out);
  check("limits are on", /limits: on \(connections [1-9]\d*, per peer [1-9]\d*, relay slots [1-9]\d*, relay bytes [1-9]\d*, seats per Hub [1-9]\d*\)/.test(first.out), first.out);
  const addrs = JSON.parse(/addresses: (\[.*\])/.exec(first.out)?.[1] ?? "[]");
  const port = Number(/\/ip4\/127\.0\.0\.1\/tcp\/(\d+)/.exec(addrs.join(" "))?.[1]);
  check("listens on 127.0.0.1", port > 0 && (await tcpOpen(port)), JSON.stringify(addrs));
  check("listens on no other address", addrs.every((x) => x.startsWith("/ip4/127.0.0.1/")), JSON.stringify(addrs));
  await stop(first.child);

  const second = await run(["--config", a.config], {}, { until: /addresses: .*\n/ });
  const did2 = /started: (did:key:\S+)/.exec(second.out)?.[1];
  check("same DID after a restart", Boolean(did1) && did1 === did2, `${did1} vs ${did2}`);
  await stop(second.child);

  // A wrong passphrase on the same key store must refuse to start, with no secret in the error.
  writeFileSync(a.pass + ".good", readFileSync(a.pass));
  const stored2 = await run(["--store-passphrase", a.pass], { SAPPS_NEW_PASS: wrong });
  check("second passphrase stored", stored2.code === 0, stored2.out);
  // The service stays up in a problem mode and writes the plain status page: red, with the fix.
  const bad = await run(["--config", a.config], {}, { until: /could not start \(bad_passphrase\)/, timeoutMs: 30_000 });
  await new Promise((r) => setTimeout(r, 1500));
  const page = join(a.dir, "status", "status.html");
  check("wrong passphrase refuses to start, and the status page says what to do", /could not start \(bad_passphrase\)/.test(bad.out) && !/started: did:key/.test(bad.out) && existsSync(page) && /type your passphrase again/i.test(readFileSync(page, "utf8")), `${bad.code} ${bad.out}`);
  if (bad.child.exitCode === null) await stop(bad.child);

  // Canary scan: no file under the temp folder and no captured output holds either passphrase (UTF-8 or UTF-16).
  const needles = [canary, wrong].flatMap((s) => [Buffer.from(s, "utf8"), Buffer.from(s, "utf16le"), Buffer.from(Buffer.from(s).toString("base64"))]);
  const hits = [];
  let files = 0;
  for (const f of walk(root)) { files++; const b = readFileSync(f); if (needles.some((n) => b.includes(n))) hits.push(f); }
  const outAll = Buffer.from(captured.join(""));
  if (needles.some((n) => outAll.includes(n))) hits.push("(captured stdout/stderr)");
  check(`passphrase found 0 times in ${files} files and ${outAll.length} bytes of output`, hits.length === 0, hits.join(", "));
} finally {
  rmSync(root, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
