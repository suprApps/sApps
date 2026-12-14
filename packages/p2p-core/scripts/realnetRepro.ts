// Local repro of the real-network browser run, forced TURN: a local Seednode, `realnet.ts hub --turn --debug-ice` and a headless Chromium
// page with relay-only. Needs CF_TURN_KEY_ID and CF_TURN_API_TOKEN in the environment or a .env file (path in REALNET_ENV, default ./.env). Never printed.
//   pnpm.cmd exec tsx scripts/realnetRepro.ts [--runs N] [--no-relay-only]
// Prints the Hub's ICE lines and the page's lines, then one summary line per run. Exit 0 when every run passes.
// --runs N reuses one page identity and one Hub process, so back-to-back sign-ins can trip over the previous run's connections;
// for independent runs, start the script N times.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { createEventBus } from "../src/messaging/bus.js";
import { createNode, startNode, stopNode } from "../src/network/node.js";
import type { P2PCoreConfig } from "../src/config.js";
import { startPageServer } from "./realnetPageServer.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const envFile = process.env.REALNET_ENV ?? path.join(ROOT, ".env");
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
  }
}
const runs = Number(process.argv[process.argv.indexOf("--runs") + 1]) || 1;
const relayOnly = !process.argv.includes("--no-relay-only");

const network = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: [], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "client",
  natTimeouts: { stunMs: 3000, turnMs: 5000, seednodeMs: 10000 }, bootstrapTimeoutMs: 1000, reconnectIntervalMs: 60_000,
  dhtQueryTimeoutMs: 1000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

const dir = mkdtempSync(path.join(tmpdir(), "sapps-repro-"));
const seed = await createNode(network({ listenAddrs: ["/ip4/127.0.0.1/tcp/0/ws"], dhtMode: "server" }), { relayServer: {} });
await startNode(seed, createEventBus());
const page = await startPageServer({ port: 0, env: process.env });
const browser = await chromium.launch({ headless: true });
const seedAddr = seed.getMultiaddrs().map((a) => a.toString()).find((a) => a.includes("/ws/p2p/"))!;
const ctx = await browser.newContext();
const p = await ctx.newPage();
await p.goto(`${page.url}?local=1&debug=1#t=${page.token}`);
const clientDid = (await p.locator("#did").textContent())!;
const cfg = path.join(dir, "hub.json");
writeFileSync(cfg, JSON.stringify({ network: network({ seednodeEndpoints: [seedAddr] }), clientAllow: [clientDid] }));
const hub = spawn(process.execPath, ["--import", "tsx", "scripts/realnet.ts", "hub", "--config", cfg, "--key-file", path.join(dir, "hub.key.json"), "--turn", "--debug-ice"], { cwd: ROOT, env: process.env });
const hubLines: string[] = [];
let buf = "";
const hubDid = await new Promise<string>((ok, no) => {
  const timer = setTimeout(() => no(new Error(`hub not ready: ${hubLines.slice(-5).join(" | ")}`)), 60_000);
  hub.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    const parts = buf.split("\n");
    buf = parts.pop() ?? "";
    for (const line of parts) {
      hubLines.push(line);
      const row = JSON.parse(line) as { stage: string; did?: string };
      if (row.stage === "hub_ready") { clearTimeout(timer); ok(row.did!); }
    }
  });
  hub.stderr.on("data", (d: Buffer) => hubLines.push(`stderr: ${d.toString().trim()}`));
  hub.once("exit", (code) => no(new Error(`hub exited ${code}: ${hubLines.join(" | ")}`)));
});

let failed = 0;
for (let i = 1; i <= runs; i++) {
  hubLines.length = 0;
  await p.locator("#seed").fill(seedAddr);
  await p.locator("#hub").fill(hubDid);
  await p.locator("#turn").check();
  if (relayOnly) await p.locator("#relay").check();
  await p.locator("#run").click();
  await p.waitForFunction(() => /PASS|FAIL/.test(document.getElementById("verdict")?.textContent ?? ""), undefined, { timeout: 90_000 });
  const lines = ((await p.locator("#out").textContent()) ?? "").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  const verdict = await p.locator("#verdict").textContent();
  console.log(`--- run ${i}: ${verdict}`);
  for (const l of lines) console.log(`page   ${JSON.stringify(l)}`);
  for (const l of hubLines) if (/"stage":"(ice_|pc_state|turn_)/.test(l)) console.log(`hub    ${l}`);
  const ct = lines.find((l) => l.stage === "candidate_type")?.type;
  const ok = verdict === "PASS" && lines.some((l) => l.stage === "signin_webrtc" && l.ok === true) && (!relayOnly || String(ct).includes("relay"));
  console.log(`SUMMARY run ${i}: ${ok ? "ok" : "FAILED"} candidate_type=${String(ct)}`);
  if (!ok) failed++;
}
await browser.close();
hub.kill();
await stopNode(seed);
await page.close();
rmSync(dir, { recursive: true, force: true });
process.exit(failed === 0 ? 0 : 1);
