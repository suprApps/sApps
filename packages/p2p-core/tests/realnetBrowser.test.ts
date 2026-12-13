// Local smoke of the real-network kit with a REAL headless Chromium and no TURN:
// a Seednode (relay, plain ws on 127.0.0.1), `realnet.ts hub` as its own process, the page server, and the page run once.
// Passes when the page's final line says pass:true. If Chromium cannot launch, the test fails.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { createEventBus } from "../src/messaging/bus.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import type { P2PCoreConfig } from "../src/config.js";
import { startPageServer, type PageServer } from "../scripts/realnetPageServer.js";

const ROOT = path.resolve(__dirname, "..");
const network = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: [], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "client",
  natTimeouts: { stunMs: 3000, turnMs: 5000, seednodeMs: 10000 }, bootstrapTimeoutMs: 1000, reconnectIntervalMs: 60_000,
  dhtQueryTimeoutMs: 1000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

let dir: string;
let seed: HubNode;
let page: PageServer;
let browser: Browser;
let hub: ChildProcess | null = null;
const hubLines: string[] = [];

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "sapps-realnet-browser-"));
  seed = await createNode(network({ listenAddrs: ["/ip4/127.0.0.1/tcp/0/ws"], dhtMode: "server" }), { relayServer: {} });
  await startNode(seed, createEventBus());
  page = await startPageServer({ port: 0, env: {} });
  browser = await chromium.launch({ headless: true });
}, 90_000);

afterAll(async () => {
  await browser?.close().catch(() => {});
  hub?.kill();
  if (seed) await stopNode(seed);
  await page?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("realnet browser page", () => {
  it("runs once against a local Seednode and a realnet.ts hub process and ends with PASS", async () => {
    const seedAddr = seed.getMultiaddrs().map((a) => a.toString()).find((a) => a.includes("/ws/p2p/"))!;
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    const errors: string[] = [];
    p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(`${page.url}?local=1`);
    const clientDid = (await p.locator("#did").textContent())!;
    expect(clientDid).toMatch(/^did:key:z/);

    // The Hub needs the page's DID in clientAllow before it starts.
    const cfg = path.join(dir, "hub.json");
    writeFileSync(cfg, JSON.stringify({ network: network({ seednodeEndpoints: [seedAddr] }), clientAllow: [clientDid] }));
    hub = spawn(process.execPath, ["--import", "tsx", "scripts/realnet.ts", "hub", "--config", cfg, "--key-file", path.join(dir, "hub.key.json")], { cwd: ROOT });
    const hubDid = await new Promise<string>((ok, no) => {
      const timer = setTimeout(() => no(new Error(`hub not ready: ${hubLines.join(" | ")}`)), 60_000);
      let buf = "";
      hub!.stdout!.on("data", (d: Buffer) => {
        buf += d.toString();
        for (const line of buf.split("\n").slice(0, -1)) {
          hubLines.push(line);
          const row = JSON.parse(line) as { stage: string; did?: string };
          if (row.stage === "hub_ready") {
            clearTimeout(timer);
            ok(row.did!);
          }
        }
        buf = buf.slice(buf.lastIndexOf("\n") + 1);
      });
      hub!.stderr!.on("data", (d: Buffer) => hubLines.push(`stderr: ${d.toString().trim()}`));
      hub!.once("exit", (code) => no(new Error(`hub exited ${code}: ${hubLines.join(" | ")}`)));
    });

    await p.locator("#seed").fill(seedAddr);
    await p.locator("#hub").fill(hubDid);
    await p.locator("#turn").uncheck();
    await p.locator("#run").click();
    await p.waitForFunction(() => /PASS|FAIL/.test(document.getElementById("verdict")?.textContent ?? ""), undefined, { timeout: 60_000 });

    const lines = ((await p.locator("#out").textContent()) ?? "").trim().split("\n").map((l) => JSON.parse(l) as { stage: string; ok?: boolean; pass?: boolean; type?: string | null });
    expect(errors).toEqual([]);
    expect(await p.locator("#verdict").textContent()).toBe("PASS");
    expect(lines.at(-1)).toMatchObject({ stage: "final", pass: true });
    expect(lines.find((l) => l.stage === "signin_relay")).toMatchObject({ ok: true });
    expect(lines.find((l) => l.stage === "candidate_type")?.type).toMatch(/^\w+\/\w+$/); // Chrome reports the selected ICE pair
    console.log(lines.map((l) => JSON.stringify(l)).join("\n"));
    await ctx.close();
  }, 120_000);
});
