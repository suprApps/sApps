// Real quick-tunnel check: N times, start a Seednode with a real Cloudflare quick tunnel, wait for its public address,
// dial it over wss from this PC, then kill cloudflared and time how long the health report takes to say DOWN.
// Prints one JSON line per run and a summary line. Free, no account. Uses a high random local port and a temp dir.
//   cd <repo>\packages\seednode
//   node --import tsx scripts/quickTunnelRun.ts --runs 10 --cloudflared installer\.cache\cloudflared-2026.12.0-windows-amd64.exe
import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createEventBus, createNode, generateKeyPair, keyPairSigner, startNode, stopNode, type P2PCoreConfig } from "@sapps/p2p-core";
import { startSeednode } from "../src/seednode.js";
import { isSeednodeReply } from "../src/tunnel.js";

const arg = (name: string, dflt: string): string => { const i = process.argv.indexOf(name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : dflt; };
const RUNS = Number(arg("--runs", "10"));
const CLOUDFLARED = resolve(arg("--cloudflared", "installer/.cache/cloudflared-2026.12.0-windows-amd64.exe"));
const DEBUG = process.argv.includes("--debug");
const debugCheck = async (host: string, timeoutMs: number): Promise<boolean> => {
  try {
    const res = await fetch(`https://${host}/`, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
    const body = await res.text();
    console.error("check", res.status, JSON.stringify(body.slice(0, 80)));
    return isSeednodeReply(res.status, body);
  } catch (e) { console.error("check err", (e as Error & { cause?: { code?: string } }).cause?.code ?? (e as Error).name); return false; }
};
const REANNOUNCE = arg("--reannounce", "no") === "yes";
/** Pause between runs, so the runs stay under Cloudflare's quick-tunnel rate limit (429). */
const GAP_MS = Number(arg("--gap-s", "30")) * 1000;
const multiaddrUrl = pathToFileURL(resolve("../p2p-core/node_modules/@multiformats/multiaddr/dist/src/index.js")).href;
const { multiaddr } = (await import(multiaddrUrl)) as { multiaddr: (s: string) => never };

const network = (port: number): P2PCoreConfig => ({
  listenAddrs: [`/ip4/127.0.0.1/tcp/${port}/ws`], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const health = (port: number): Promise<{ overall: string; tunnel: { state: string; host: string | null; lastError: string | null } } | null> =>
  new Promise((ok) => {
    httpGet({ host: "127.0.0.1", port, path: "/health", timeout: 1_000 }, (res) => {
      let s = ""; res.on("data", (c) => (s += c)); res.on("end", () => { try { ok(JSON.parse(s)); } catch { ok(null); } });
    }).on("error", () => ok(null)).on("timeout", function (this: { destroy(): void }) { this.destroy(); });
  });
const killPid = (pid: number) => new Promise<void>((ok) => execFile("taskkill", ["/PID", String(pid), "/F"], { shell: false, windowsHide: true, timeout: 10_000 }, () => ok()));

/** Every await in a run is capped, so one stuck step (a dial, a stop, a lookup with no network) can never hold up the next run. */
class StepTimeout extends Error {}
function capped<T>(p: Promise<T>, ms: number, step: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, fail) => { timer = setTimeout(() => fail(new StepTimeout(`step "${step}" took over ${ms / 1000} s`)), ms); })])
    .finally(() => clearTimeout(timer));
}
/** Whole-run cap: a run that passes takes about 40 s; this is the most any run may take before it is failed and the next one starts. */
const RUN_CAP_MS = Number(arg("--run-cap-s", "180")) * 1000;

let pass = 0;
const downTimes: number[] = [];
const addrTimes: number[] = [];
for (let run = 1; run <= RUNS; run++) {
  const dir = mkdtempSync(join(tmpdir(), "sapps-qt-"));
  const t0 = Date.now();
  const rec: Record<string, unknown> = { run, ok: false };
  /** ms since the run started when each step began; a stuck run names its last step. */
  const steps: Record<string, number> = {};
  const step = (name: string) => { steps[name] = Date.now() - t0; };
  let seed: Awaited<ReturnType<typeof startSeednode>> | null = null;
  let client: Awaited<ReturnType<typeof createNode>> | null = null;
  const body = async () => {
    const port = randomInt(20_000, 60_000);
    const pidFile = join(dir, "cloudflared.pid");
    step("start");
    seed = await capped(startSeednode({
      seednodeId: "qt", dataDir: join(dir, "data"), keystoreDir: join(dir, "keys"), passphrase: "quick tunnel test passphrase", createKeyIfMissing: true,
      network: network(port), tunnel: { cloudflaredPath: CLOUDFLARED, pidFile, ...(DEBUG ? { check: debugCheck, onLog: (l: string) => console.error("cf:", l.slice(0, 160)) } : {}) }, health: { port: 0 },
    }), 30_000, "start Seednode");
    step("wait address");
    while (seed.addrs.length === 0 && Date.now() - t0 < 90_000) {
      // Cloudflare said 429: the next try is 2 minutes away, past this wait. Fail now and move on.
      if (seed.tunnelStatus()?.reason === "rate_limited") throw new Error(`rate limited by Cloudflare (${seed.tunnelStatus()?.lastError ?? "429"})`);
      await sleep(100);
    }
    if (seed.addrs.length === 0) throw new Error(`no public address in 90 s (${seed.tunnelStatus()?.lastError ?? "no error"})`);
    rec.timeToAddressMs = Date.now() - t0;
    const addr = seed.addrs[0]!;
    rec.host = seed.tunnelStatus()?.host;

    step("client");
    client = await capped(createNode(network(0), { identity: keyPairSigner(generateKeyPair()) }), 20_000, "create client");
    await capped(startNode(client, createEventBus()), 20_000, "start client");
    step("dial");
    let conn: Awaited<ReturnType<typeof client.dial>> | null = null;
    for (let attempt = 1; attempt <= 5 && !conn; attempt++) {
      try { conn = await capped(client.dial(multiaddr(addr), { signal: AbortSignal.timeout(10_000) }), 15_000, "dial"); } catch (e) { const ev = e as { message?: string; error?: { message?: string; code?: string; cause?: { code?: string } } }; rec.dialError = `${ev.message ?? ""} ${ev.error?.message ?? ""} ${ev.error?.code ?? ""} ${ev.error?.cause?.code ?? ""}`.trim().slice(0, 300); await sleep(1_000); }
    }
    if (!conn) throw new Error("wss dial through the public name failed");
    if (conn.remotePeer.toString() !== seed.node.peerId.toString()) throw new Error("dialed a different peer");
    rec.dialMs = Date.now() - t0;
    rec.remoteAddr = conn.remoteAddr.toString().replace(/\/p2p\/.*/, "");
    await capped(conn.close(), 5_000, "close connection").catch(() => {});
    step("kill");

    // Kill cloudflared the hard way and time the health report.
    const hp = seed.healthPort!;
    const before = await capped(health(hp), 5_000, "health");
    if (before?.overall !== "ok") throw new Error(`health was ${before?.overall} before the kill`);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const tk = Date.now();
    await capped(killPid(pid), 12_000, "taskkill");
    let down = -1;
    while (Date.now() - tk < 20_000) {
      const h = await capped(health(hp), 5_000, "health");
      if (h?.overall === "down") { down = Date.now() - tk; break; }
      await sleep(100);
    }
    rec.downMs = down;
    if (down < 0 || down > 15_000) throw new Error(`not DOWN within 15 s (${down} ms)`);
    downTimes.push(down);
    rec.downError = (await capped(health(hp), 5_000, "health"))?.tunnel.lastError;

    if (REANNOUNCE) {
      const tr = Date.now();
      while (seed.addrs.length === 0 && Date.now() - tr < 90_000) await sleep(100);
      rec.reannounceMs = seed.addrs.length ? Date.now() - tr : -1;
      rec.newHost = seed.tunnelStatus()?.host;
      rec.hostChanged = rec.newHost !== rec.host;
      if (seed.addrs.length === 0) throw new Error("no new address after restart");
    }
  };
  try {
    await capped(body(), RUN_CAP_MS, "whole run");
    rec.ok = true;
    pass++;
    addrTimes.push(rec.timeToAddressMs as number);
  } catch (e) {
    rec.error = (e as Error).message.slice(0, 200);
    rec.tunnel = seed?.tunnelStatus();
  } finally {
    // Cleanup is capped too; a node that will not stop is left to the process exit, and the next run still starts on time.
    step("cleanup");
    if (client) await capped(stopNode(client), 15_000, "stop client").catch((e: Error) => { rec.cleanupError = e.message; });
    if (seed) await capped(seed.stop(), 15_000, "stop Seednode").catch((e: Error) => { rec.cleanupError = e.message; });
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }); } catch { rec.leftTempDir = dir; }
    rec.steps = steps;
    rec.runMs = Date.now() - t0;
  }
  process.stdout.write(JSON.stringify(rec) + "\n");
  if (run < RUNS) await sleep(GAP_MS);
}
const stat = (a: number[]) => (a.length ? { min: Math.min(...a), max: Math.max(...a), avg: Math.round(a.reduce((x, y) => x + y, 0) / a.length) } : null);
process.stdout.write(JSON.stringify({ summary: true, runs: RUNS, passed: pass, timeToAddressMs: stat(addrTimes), downMs: stat(downTimes) }) + "\n");
process.exit(pass === RUNS ? 0 : 1);
