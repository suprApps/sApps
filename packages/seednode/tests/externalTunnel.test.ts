// Tunnel as its own service: the watcher reads cloudflared's /quicktunnel metrics (a fake metrics server here), never starts anything.
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { P2PCoreConfig } from "@sapps/p2p-core";
import { defaultMetrics, defaultServiceState, ExternalTunnelWatcher, tailFile, type ExternalTunnelOptions } from "../src/externalTunnel.js";
import { startSeednode, SeednodeAnnounceError, type Seednode } from "../src/seednode.js";
import { loadSeednodeConfig, runSeednode } from "../src/run.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 5_000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("timeout"); await sleep(5); } };
const HOST = "quiet-fox-1234.trycloudflare.com";

/** A stand-in for cloudflared's metrics port. `body` = what GET /quicktunnel answers. */
function fakeMetrics() {
  let body: string | null = JSON.stringify({ hostname: HOST });
  const server: Server = createServer((req, res) => {
    if (req.url !== "/quicktunnel" || body === null) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(body);
  });
  return {
    server,
    set(b: string | null) { body = b; },
    listen: () => new Promise<number>((ok) => server.listen(0, "127.0.0.1", () => ok((server.address() as { port: number }).port))),
    close: () => new Promise<void>((ok) => { server.close(() => ok()); server.closeAllConnections(); }),
  };
}

const network = (): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0/ws"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});

describe("ExternalTunnelWatcher", () => {
  const m = fakeMetrics();
  const live: ExternalTunnelWatcher[] = [];
  let port = 0;
  const watcher = (o: Partial<ExternalTunnelOptions> = {}) => {
    const w = new ExternalTunnelWatcher({ metricsPort: port, pollIntervalMs: 20, check: async () => true, dnsReady: async () => true, ...o });
    live.push(w);
    return w;
  };
  afterEach(async () => { while (live.length) await live.pop()!.stop(); m.set(JSON.stringify({ hostname: HOST })); });

  beforeAll(async () => { port = await m.listen(); });
  afterAll(async () => { await m.close(); });

  it("boot grace: a tunnel with no answer and 'no internet' in its log stays starting inside the grace, then goes down", async () => {
    m.set(null);
    const w = watcher({ metricsPort: 1, logFile: "x", readLog: () => "ERR failed to dial: no such host", graceMs: 300 });
    w.start();
    await sleep(120);
    expect(w.getStatus()).toMatchObject({ state: "starting", reason: "no_internet", lastError: null });
    await until(() => w.getStatus().state === "down");
    expect(w.getStatus().reason).toBe("no_internet");
  });

  it("boot grace: the default is 60 s, so a silent tunnel is starting, never down, right after start", async () => {
    const w = watcher({ metricsPort: 1 });
    w.start();
    await sleep(150);
    expect(w.getStatus().state).toBe("starting");
  });

  it("boot grace does not hide a rate limit", async () => {
    const w = watcher({ metricsPort: 1, logFile: "x", readLog: () => "ERR 429 Too Many Requests" });
    w.start();
    await until(() => w.getStatus().state === "down");
    expect(w.getStatus().reason).toBe("rate_limited");
  });
  it("reads the hostname from /quicktunnel and goes up after one public check", async () => {
    const seen: Array<string | null> = [];
    const w = watcher({ onAddress: (a) => seen.push(a) });
    w.start();
    await until(() => w.getStatus().state === "up");
    expect(w.getStatus()).toMatchObject({ host: HOST, address: `/dns4/${HOST}/tcp/443/tls/ws`, reason: null });
    await until(() => seen.length > 0);
    expect(seen[0]).toBe(`/dns4/${HOST}/tcp/443/tls/ws`);
  });

  it("hostname missing: starting, not down", async () => {
    m.set(JSON.stringify({ hostname: "" }));
    const w = watcher(); w.start();
    await sleep(120);
    expect(w.getStatus()).toMatchObject({ state: "starting", host: null, address: null });
  });

  it("hostname missing and the tunnel log says 429: down, rate_limited", async () => {
    m.set(JSON.stringify({}));
    const w = watcher({ logFile: "x", readLog: () => "INF Requesting new quick Tunnel\nERR failed to request quick Tunnel status 429 Too Many Requests\n" });
    w.start();
    await until(() => w.getStatus().state === "down");
    expect(w.getStatus().reason).toBe("rate_limited");
  });

  it("a name in the log after the 429 means the old error is ignored", async () => {
    m.set(JSON.stringify({}));
    const w = watcher({ logFile: "x", readLog: () => `status 429\nINF |  https://${HOST}  |\n` });
    w.start(); await sleep(120);
    expect(w.getStatus().state).toBe("starting");
  });

  it("metrics down: cannot_start when the service is missing", async () => {
    const dead = fakeMetrics(); const p = await dead.listen(); await dead.close();
    const w = watcher({ metricsPort: p, serviceName: "sapps-seednode-tunnel", serviceState: async () => "missing" });
    w.start();
    await until(() => w.getStatus().state === "down");
    expect(w.getStatus().reason).toBe("cannot_start");
  });

  it("metrics down: no_internet from the log, else exited after the grace time", async () => {
    const dead = fakeMetrics(); const p = await dead.listen(); await dead.close();
    const a = watcher({ metricsPort: p, graceMs: 50, logFile: "x", readLog: () => "ERR dial tcp: lookup api.trycloudflare.com: no such host" });
    a.start();
    const b = watcher({ metricsPort: p, graceMs: 300, serviceState: async () => "stopped", serviceName: "s" });
    b.start();
    await until(() => a.getStatus().state === "down");
    expect(a.getStatus().reason).toBe("no_internet");
    expect(b.getStatus().state).toBe("starting"); // still within the grace time
    await until(() => b.getStatus().state === "down");
    expect(b.getStatus()).toMatchObject({ reason: "exited", lastError: "The tunnel service is stopped." });
  });

  it("public name not reaching the Seednode: down, not_answering; recovers on its own", async () => {
    let ok = true;
    const w = watcher({ check: async () => ok, failuresToDown: 2, graceMs: 0 });
    w.start();
    await until(() => w.getStatus().state === "up");
    ok = false;
    await until(() => w.getStatus().state === "down");
    expect(w.getStatus()).toMatchObject({ reason: "not_answering", address: null });
    ok = true;
    await until(() => w.getStatus().state === "up");
  });

  it("follows a new name when the tunnel service got one", async () => {
    const seen: Array<string | null> = [];
    const w = watcher({ onAddress: (a) => seen.push(a) }); w.start();
    await until(() => w.getStatus().state === "up");
    m.set(JSON.stringify({ hostname: "other-name-9.trycloudflare.com" }));
    await until(() => w.getStatus().host === "other-name-9.trycloudflare.com" && w.getStatus().state === "up");
    expect(seen.at(-1)).toBe("/dns4/other-name-9.trycloudflare.com/tcp/443/tls/ws");
  });

  it("defaultMetrics: name, none, and down", async () => {
    expect(await defaultMetrics(port, 1_000)).toEqual({ host: HOST });
    m.set("not json");
    expect(await defaultMetrics(port, 1_000)).toBe("none");
    m.set(JSON.stringify({ hostname: "evil.example.com" })); // only a quick-tunnel name counts
    expect(await defaultMetrics(port, 1_000)).toBe("none");
    m.set(null);
    expect(await defaultMetrics(port, 1_000)).toBe("none");
    const dead = fakeMetrics(); const p = await dead.listen(); await dead.close();
    expect(await defaultMetrics(p, 500)).toBe("down");
  });

  it("defaultServiceState refuses odd names; start twice and stop are safe; a failing public check before the grace time stays starting", async () => {
    expect(await defaultServiceState("a b; calc")).toBe("unknown");
    expect(["running", "stopped", "missing", "unknown"]).toContain(await defaultServiceState("sapps-no-such-service-xyz"));
    const w = watcher({ check: async () => false, graceMs: 60_000 });
    w.start(); w.start();
    await sleep(150);
    expect(w.getStatus()).toMatchObject({ state: "starting", host: HOST });
    await w.stop();
    const before = w.getStatus().changedAt;
    await sleep(60);
    expect(w.getStatus().changedAt).toBe(before);
  });

  it("tailFile reads the end of a file and survives a missing one", () => {
    const d = mkdtempSync(join(tmpdir(), "sapps-tail-"));
    try {
      writeFileSync(join(d, "l.log"), "a".repeat(20_000) + "END");
      expect(tailFile(join(d, "l.log"))).toHaveLength(8_192);
      expect(tailFile(join(d, "l.log")).endsWith("END")).toBe(true);
      expect(tailFile(join(d, "none.log"))).toBe("");
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

describe("Seednode with the tunnel as its own service", () => {
  const dirs: string[] = [];
  const seeds: Seednode[] = [];
  afterEach(async () => { while (seeds.length) await seeds.pop()!.stop(); while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
  const dir = () => { const d = mkdtempSync(join(tmpdir(), "sapps-ext-")); dirs.push(d); return d; };

  it("a Seednode restart keeps the same name and is ok in under 5 s, without any new tunnel", async () => {
    const m = fakeMetrics(); const port = await m.listen();
    const d = dir();
    const start = () => startSeednode({
      seednodeId: "seed-1", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: "correct horse battery staple", createKeyIfMissing: true, network: network(),
      tunnelService: { metricsPort: port, check: async () => true, dnsReady: async () => true },
      health: { port: 0, statusFile: join(d, "status", "health.json") },
    });
    try {
      const first = await start(); seeds.push(first);
      await until(() => first.tunnelStatus()?.state === "up");
      const addr = first.addrs[0];
      expect(addr).toBe(`/dns4/${HOST}/tcp/443/tls/ws/p2p/${first.node.peerId.toString()}`);
      await first.stop(); seeds.pop(); // "the crash": the fake tunnel (metrics server) stays up
      const t0 = Date.now();
      const second = await start(); seeds.push(second);
      await until(() => JSON.parse(readFileSync(join(d, "status", "health.json"), "utf8")).overall === "ok", 5_000);
      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(second.addrs[0]).toBe(addr);
    } finally { await m.close(); }
  });

  it("runSeednode starts the service mode from a config file, with and without the optional fields", async () => {
    const d = dir();
    const net = network();
    for (const [i, tunnel] of [
      { mode: "service", metricsPort: 1 },
      { mode: "service", metricsPort: 1, serviceName: "sapps-seednode-tunnel", logFile: "logs/t.err.log" },
    ].entries()) {
      const file = join(d, `c${i}.json`);
      writeFileSync(file, JSON.stringify({ seednodeId: "s", dataDir: `data${i}`, keystoreDir: `keys${i}`, createKeyIfMissing: true, network: net, tunnel }));
      const seed = await runSeednode(loadSeednodeConfig(file), { SAPPS_KS_PASS: "correct horse battery staple" });
      seeds.push(seed);
      expect(seed.tunnelStatus()?.state).toBe("starting");
      expect(seed.addrs).toEqual([]);
    }
  });

  it("is refused together with tunnel or announceAddrs; the config file reads the service mode", async () => {
    const d = dir();
    const base = { seednodeId: "s", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: "correct horse battery staple", createKeyIfMissing: true, network: network() };
    await expect(startSeednode({ ...base, tunnelService: { metricsPort: 4198 }, tunnel: { cloudflaredPath: "x" } })).rejects.toBeInstanceOf(SeednodeAnnounceError);
    await expect(startSeednode({ ...base, tunnelService: { metricsPort: 4198 }, announceAddrs: ["/dns4/a.example.com/tcp/443/tls/ws"] })).rejects.toBeInstanceOf(SeednodeAnnounceError);
    writeFileSync(`${d}/c.json`, JSON.stringify({ seednodeId: "s", dataDir: "d", keystoreDir: "k", network: network(), tunnel: { mode: "service", metricsPort: 4198, serviceName: "sapps-seednode-tunnel", logFile: "../logs/t.err.log" } }));
    const cfg = loadSeednodeConfig(`${d}/c.json`);
    expect(cfg.tunnel).toEqual({ mode: "service", metricsPort: 4198, serviceName: "sapps-seednode-tunnel", logFile: resolve(d, "../logs/t.err.log") });
  });
});
