// Build the Windows installer for the Seednode.
//   pnpm.cmd -F @sapps/seednode run build:installer          (stage + compile the installer)
//   pnpm.cmd -F @sapps/seednode run build:installer -- --stage-only   (stage only; no Inno Setup needed)
// Output: installer/out/sApps-Seednode-Setup-<version>.exe. Nothing is committed from .cache, staging or out.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { get } from "node:https";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(here, "..");
const cache = join(here, ".cache");
export const staging = join(here, "staging");

/** Pinned downloads. sha256 comes from the publisher: nodejs.org SHASUMS256.txt, the GitHub release asset digest for WinSW, and the checksum list in the cloudflared release notes (same value as the asset digest). */
export const PINS = {
  node: {
    url: "https://nodejs.org/dist/v26.14.0/win-x64/node.exe",
    sha256: "14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623",
    file: "node-v26.14.0-win-x64.exe",
  },
  winsw: {
    url: "https://github.com/winsw/winsw/releases/download/v2.15.0/WinSW-x64.exe",
    sha256: "224bc2a25e9a7897cd465fa77e1e042d8fe317e48ab45c6f8ae1f15452f8f99a",
    file: "WinSW-v2.15.0-x64.exe",
  },
  // Quick tunnel client. Release 2026.12.0 (built 2026-12-03). Checksum: the release notes of github.com/cloudflare/cloudflared/releases/tag/2026.12.0.
  cloudflared: {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.12.0/cloudflared-windows-amd64.exe",
    sha256: "d0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba",
    file: "cloudflared-2026.12.0-windows-amd64.exe",
  },
};

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function download(url, dest, hops = 0) {
  return new Promise((ok, fail) => {
    if (hops > 5) return fail(new Error(`too many redirects for ${url}`));
    get(url, { headers: { "user-agent": "sapps-installer-build" } }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url);
        if (next.protocol !== "https:") return fail(new Error("redirect to a non-https address refused"));
        return download(next.href, dest, hops + 1).then(ok, fail);
      }
      if (res.statusCode !== 200) return fail(new Error(`download failed (${res.statusCode}): ${url}`));
      const out = createWriteStream(dest);
      res.pipe(out);
      out.on("finish", () => out.close(() => ok()));
      out.on("error", fail);
    }).on("error", fail);
  });
}

/** Return the cached, verified file. A file whose hash differs is deleted and the build stops. */
export async function fetchPinned(pin) {
  mkdirSync(cache, { recursive: true });
  const file = join(cache, pin.file);
  if (!existsSync(file)) {
    const part = `${file}.part`;
    console.log(`downloading ${pin.url}`);
    await download(pin.url, part);
    renameSync(part, file);
  }
  const got = sha256(file);
  if (got !== pin.sha256) {
    rmSync(file, { force: true });
    throw new Error(`SHA-256 mismatch for ${pin.url}\n  expected ${pin.sha256}\n  got      ${got}\n(the cached file was deleted)`);
  }
  return file;
}

/** Point better-sqlite3's prebuilt addon at app\native\ (next to the bundle) instead of a path inside node_modules. */
const nativePlugin = {
  name: "sapps-native-addon",
  setup(b) {
    b.onResolve({ filter: /prebuilds[\\/]win32-x64\.node$/ }, () => ({ path: "./native/win32-x64.node", external: true }));
  },
};

/** node-datachannel (WebRTC, pulled in by p2p-core) finds its addon by guessing paths and package names. Load it from app\native\ instead. */
const dataChannelPlugin = {
  name: "sapps-datachannel-addon",
  setup(b) {
    b.onLoad({ filter: /node-datachannel[\\/]dist[\\/]esm[\\/]lib[\\/]node-datachannel\.mjs$/ }, (args) => {
      const src = readFileSync(args.path, "utf8");
      const call = "const nodeDataChannel = loadBinding();";
      if (!src.includes(call)) throw new Error("node-datachannel changed: cannot point it at app\\native (update dataChannelPlugin)");
      return { contents: src.replace(call, `const nodeDataChannel = cjsModule.createRequire(import.meta.url)("./native/node_datachannel.node");`), loader: "js", resolveDir: dirname(args.path) };
    });
  },
};

export async function bundle() {
  const out = join(staging, "app", "seednode.mjs");
  await build({
    entryPoints: [join(here, "src", "serviceMain.ts")],
    outfile: out,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    tsconfig: join(pkgDir, "tsconfig.json"),
    alias: { "better-sqlite3": "better-sqlite3/win32-x64" },
    plugins: [nativePlugin, dataChannelPlugin],
    banner: { js: 'import { createRequire as __sappsCreateRequire } from "node:module"; const require = __sappsCreateRequire(import.meta.url);' },
    legalComments: "none",
    logLevel: "warning",
  });
  return out;
}

function findSqliteAddon() {
  const pnpm = resolve(pkgDir, "..", "..", "node_modules", ".pnpm");
  const viaLink = join(pkgDir, "node_modules", "better-sqlite3", "prebuilds", "win32-x64.node");
  if (existsSync(viaLink)) return viaLink;
  throw new Error(`better-sqlite3 prebuild win32-x64.node not found (looked in ${viaLink}; pnpm store ${pnpm}). Run pnpm.cmd install.`);
}

function findDataChannelAddon() {
  const store = resolve(pkgDir, "..", "..", "node_modules", ".pnpm");
  const dir = existsSync(store) ? readdirSync(store).find((d) => d.startsWith("@node-datachannel+win32-x64-msvc@")) : undefined;
  const p = dir && join(store, dir, "node_modules", "@node-datachannel", "win32-x64-msvc", "node_datachannel.node");
  if (!p || !existsSync(p)) throw new Error("node-datachannel win32-x64 addon not found in node_modules/.pnpm. Run pnpm.cmd install.");
  return p;
}

export async function stage() {
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(join(staging, "app", "native"), { recursive: true });
  const [node, winsw, cloudflared] = [await fetchPinned(PINS.node), await fetchPinned(PINS.winsw), await fetchPinned(PINS.cloudflared)];
  copyFileSync(node, join(staging, "node.exe"));
  copyFileSync(cloudflared, join(staging, "cloudflared.exe")); // run by the Seednode for the automatic address
  copyFileSync(winsw, join(staging, "sapps-seednode.exe")); // WinSW reads sapps-seednode.xml next to it
  copyFileSync(join(here, "sapps-seednode.xml"), join(staging, "sapps-seednode.xml"));
  // The tunnel is its own service, so a Seednode crash keeps it (and its public name): a second WinSW copy, its XML and cloudflared's settings.
  copyFileSync(winsw, join(staging, "sapps-seednode-tunnel.exe"));
  copyFileSync(join(here, "sapps-seednode-tunnel.xml"), join(staging, "sapps-seednode-tunnel.xml"));
  copyFileSync(join(here, "cloudflared-quick.yml"), join(staging, "cloudflared-quick.yml"));
  copyFileSync(join(here, "open-status.cmd"), join(staging, "open-status.cmd")); // the "Is my Seednode working?" shortcut runs it
  copyFileSync(join(here, "seednode.config.template.json"), join(staging, "app", "seednode.config.template.json"));
  copyFileSync(findSqliteAddon(), join(staging, "app", "native", "win32-x64.node"));
  copyFileSync(findDataChannelAddon(), join(staging, "app", "native", "node_datachannel.node"));
  // seednode.ts reads its version from ..\package.json relative to the bundle.
  const version = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).version;
  writeFileSync(join(staging, "package.json"), JSON.stringify({ name: "@sapps/seednode", version }) + "\n");
  await bundle();
  console.log(`staged in ${staging}`);
}

function findIscc() {
  const local = process.env.LOCALAPPDATA ?? "";
  const pf = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles].filter(Boolean);
  const cands = [process.env.ISCC, join(local, "Programs", "Inno Setup 6", "ISCC.exe"), ...pf.map((p) => join(p, "Inno Setup 6", "ISCC.exe"))];
  const found = cands.find((c) => c && existsSync(c));
  if (!found) throw new Error("Inno Setup 6 (ISCC.exe) not found. Install it: winget install JRSoftware.InnoSetup  (or set ISCC to the path of ISCC.exe)");
  return found;
}

async function main() {
  const version = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).version;
  await stage();
  if (process.argv.includes("--stage-only")) return;
  const r = spawnSync(findIscc(), [`/DAppVersion=${version}`, "/Q", join(here, "seednode.iss")], { cwd: here, stdio: "inherit", shell: false });
  if (r.status !== 0) throw new Error(`Inno Setup failed (exit ${r.status})`);
  const exe = join(here, "out", `sApps-Seednode-Setup-${version}.exe`);
  console.log(`built ${exe} (${(statSync(exe).size / 1048576).toFixed(1)} MB)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
}
