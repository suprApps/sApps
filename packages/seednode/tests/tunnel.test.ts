// Quick-tunnel supervisor with a fake cloudflared: URL parsing, backoff, re-announce on a new name, DOWN when the child dies, health JSON.
import { EventEmitter } from "node:events";
import { createServer, get as httpGet } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { joinCodeFromAddrs, parseJoinCode, type P2PCoreConfig } from "@sapps/p2p-core";
import { backoffDelay, classifyLine, cloudflaredArgs, defaultCheck, defaultDnsReady, isSeednodeReply, QUICK_TUNNEL_CONFIG, parseQuickTunnelHost, TunnelSupervisor, type ChildLike, type TunnelStatus } from "../src/tunnel.js";
import { startSeednode, SeednodeAnnounceError, type Seednode } from "../src/seednode.js";
import { InvalidSeednodeConfig, loadSeednodeConfig, runSeednode } from "../src/run.js";

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  pid = 4242;
  kill(): boolean { this.killed = true; queueMicrotask(() => this.emit("exit", null)); return true; }
  say(text: string): void { this.stderr.emit("data", Buffer.from(text)); }
}
const asChild = (c: FakeChild) => c as unknown as ChildLike;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 3_000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("timeout"); await sleep(5); } };

describe("parseQuickTunnelHost", () => {
  it("finds the assigned name in a cloudflared log box", () => {
    expect(parseQuickTunnelHost("2026-12-14T04:00:00Z INF |  https://Quiet-Fox-1234.trycloudflare.com                                  |")).toBe("quiet-fox-1234.trycloudflare.com");
  });
  it.each([
    "ERR failed to request quick Tunnel: Post \"https://api.trycloudflare.com/tunnel\": EOF",
    "INF Requesting new quick Tunnel on trycloudflare.com...",
    "https://evil.example.com/x.trycloudflare.com",
    "",
  ])("ignores %s", (line) => expect(parseQuickTunnelHost(line)).toBeNull());
  it("uses fixed arguments and only a numeric port", () => {
    expect(cloudflaredArgs(4100)).toEqual(["tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:4100"]);
    // Our own settings file, so a named tunnel's config.yml on the same PC cannot take over the route.
    expect(cloudflaredArgs(4100, "C:\\d\\cf.yml")).toEqual(["tunnel", "--config", "C:\\d\\cf.yml", "--no-autoupdate", "--url", "http://127.0.0.1:4100"]);
  });
});

describe("isSeednodeReply", () => {
  it("accepts only the listener's empty 400, not Cloudflare's pages", () => {
    expect(isSeednodeReply(400, "Only WebSocket connections are supported")).toBe(true);
    expect(isSeednodeReply(400, "")).toBe(false);
    expect(isSeednodeReply(404, "404 page not found")).toBe(false);
    expect(isSeednodeReply(530, "<html>error 1033</html>")).toBe(false);
    expect(isSeednodeReply(502, "<html>Bad gateway</html>")).toBe(false);
    expect(isSeednodeReply(400, "<html>Bad request</html>")).toBe(false);
  });
});

describe("default probes", () => {
  it("the public check is false when nothing answers, and DNS is false for a name that cannot exist", async () => {
    expect(await defaultCheck("127.0.0.1:1", 1_000)).toBe(false);
    expect(await defaultDnsReady("no-such-name.invalid")).toBe(false);
  });

  it("the real spawn runs the program with the fixed arguments; a program that exits makes the tunnel DOWN", async () => {
    // node.exe with "tunnel --url ..." exits at once (no such script): enough to prove spawn, exit and DOWN.
    const sup = new TunnelSupervisor({ cloudflaredPath: process.execPath, localPort: 4100, backoffMs: { initial: 60_000, max: 60_000 } });
    sup.start();
    try {
      await until(() => sup.getStatus().state === "down", 10_000);
      // The last error line the program printed is kept (here node's "Cannot find module"); otherwise "stopped (exit n)".
      expect(sup.getStatus().lastError).toMatch(/Cannot find module|stopped \(exit/);
      expect(sup.getStatus().starts).toBe(1);
    } finally {
      await sup.stop();
    }
  });
});

describe("classifyLine", () => {
  it.each([
    ["ERR failed with status 429: [10000] Tunnelstore request failed", "rate_limited"],
    ["ERR failed to request quick Tunnel: Post \"https://api.trycloudflare.com/tunnel\": dial tcp: lookup api.trycloudflare.com: no such host", "no_internet"],
    ["ERR Failed to dial a quic connection error=\"failed to dial to edge with quic: timeout\"", "no_internet"],
    ["INF Registered tunnel connection", null],
  ])("%s -> %s", (line, reason) => expect(classifyLine(line)).toBe(reason));
});

describe("backoffDelay", () => {
  it("doubles from 1 s up to 30 s", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map((n) => backoffDelay(n))).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
  });
});

function harness(over: { check?: (host: string) => boolean } = {}) {
  const children: FakeChild[] = [];
  const addresses: Array<string | null> = [];
  const sup = new TunnelSupervisor({
    cloudflaredPath: "cloudflared.exe", localPort: 4100,
    spawnFn: () => { const c = new FakeChild(); children.push(c); return asChild(c); },
    check: async (host) => (over.check ? over.check(host) : true), dnsReady: async () => true,
    onAddress: (a) => addresses.push(a),
    checkIntervalMs: 20, checkTimeoutMs: 20, backoffMs: { initial: 10, max: 40 },
  });
  return { sup, children, addresses };
}

describe("TunnelSupervisor", () => {
  const live: TunnelSupervisor[] = [];
  afterEach(async () => { while (live.length) await live.pop()!.stop(); });

  it("goes up with the address once the public name answers, even when the log line is split", async () => {
    const h = harness(); live.push(h.sup);
    h.sup.start();
    expect(h.sup.getStatus().state).toBe("starting");
    h.children[0]!.say("INF |  https://aaa-bbb.try");
    h.children[0]!.say("cloudflare.com  |\n");
    await until(() => h.sup.getStatus().state === "up");
    expect(h.sup.getStatus().address).toBe("/dns4/aaa-bbb.trycloudflare.com/tcp/443/tls/ws");
    expect(h.addresses).toEqual(["/dns4/aaa-bbb.trycloudflare.com/tcp/443/tls/ws"]);
  });

  it("stays starting while the new name does not answer yet, then goes up", async () => {
    let answers = 0;
    const h = harness({ check: () => ++answers > 3 }); live.push(h.sup);
    h.sup.start();
    h.children[0]!.say("https://slow-name.trycloudflare.com\n");
    await sleep(10);
    expect(h.sup.getStatus().state).toBe("starting");
    expect(h.addresses).toEqual([]);
    await until(() => h.sup.getStatus().state === "up", 6_000);
  });

  it("is DOWN at once when cloudflared exits, restarts it, and announces the new name", async () => {
    const h = harness(); live.push(h.sup);
    h.sup.start();
    h.children[0]!.say("https://first-one.trycloudflare.com\n");
    await until(() => h.sup.getStatus().state === "up");
    const t0 = Date.now();
    h.children[0]!.emit("exit", 1);
    expect(h.sup.getStatus().state).toBe("down");
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(h.sup.getStatus().address).toBeNull();
    expect(h.sup.getStatus().lastError).toMatch(/stopped/);
    await until(() => h.children.length === 2);
    h.children[1]!.say("https://second-one.trycloudflare.com\n");
    await until(() => h.sup.getStatus().state === "up");
    expect(h.sup.getStatus().host).toBe("second-one.trycloudflare.com");
    expect(h.addresses).toEqual(["/dns4/first-one.trycloudflare.com/tcp/443/tls/ws", null, "/dns4/second-one.trycloudflare.com/tcp/443/tls/ws"]);
    expect(h.sup.getStatus().starts).toBe(2);
  });

  it("is DOWN after two failed public checks and kills and restarts cloudflared", async () => {
    let healthy = true;
    const h = harness({ check: () => healthy }); live.push(h.sup);
    h.sup.start();
    h.children[0]!.say("https://flaky-one.trycloudflare.com\n");
    await until(() => h.sup.getStatus().state === "up");
    healthy = false;
    await until(() => h.sup.getStatus().state === "down");
    expect(h.sup.getStatus().lastError).toMatch(/stopped answering/);
    await until(() => h.children.length === 2);
    expect(h.children[0]!.killed).toBe(true);
  });

  it("reads a URL that arrives without a newline, and keeps the last error line", async () => {
    const h = harness(); live.push(h.sup);
    h.sup.start();
    h.sup.start(); // a second start is ignored
    h.children[0]!.say("2026-12-14T05:00:00Z ERR failed to sufficiently increase receive buffer size\n");
    expect(h.sup.getStatus().lastError).toMatch(/receive buffer/);
    h.children[0]!.say("INF |  https://no-newline.trycloudflare.com");
    await until(() => h.sup.getStatus().state === "up");
    expect(h.sup.getStatus().lastError).toBeNull();
    expect(h.children.length).toBe(1);
  });

  it("is DOWN when the tunnel program cannot start (spawn throws, or the child reports an error), and retries", async () => {
    let calls = 0;
    const children: FakeChild[] = [];
    const sup = new TunnelSupervisor({
      cloudflaredPath: "missing.exe", localPort: 4100, check: async () => true, dnsReady: async () => true, backoffMs: { initial: 10, max: 20 },
      spawnFn: () => { if (++calls === 1) throw new Error("ENOENT"); const c = new FakeChild(); children.push(c); return asChild(c); },
    });
    live.push(sup);
    sup.start();
    expect(sup.getStatus().state).toBe("down");
    expect(sup.getStatus().lastError).toMatch(/could not be started/);
    await until(() => children.length === 1);
    children[0]!.emit("error", new Error("EACCES"));
    expect(sup.getStatus().state).toBe("down");
    await until(() => children.length === 2);
  });

  it("restarts cloudflared when a new name never answers before the deadline", async () => {
    const children: FakeChild[] = [];
    let dnsAsked = 0;
    const sup = new TunnelSupervisor({
      cloudflaredPath: "x", localPort: 4100, check: async () => false, dnsReady: async () => (++dnsAsked > 1), verifyDeadlineMs: 50,
      backoffMs: { initial: 10, max: 20 }, spawnFn: () => { const c = new FakeChild(); children.push(c); return asChild(c); },
    });
    live.push(sup);
    sup.start();
    children[0]!.say("https://never-answers.trycloudflare.com\n");
    await until(() => children.length === 2, 5_000);
    expect(children[0]!.killed).toBe(true);
    expect(dnsAsked).toBeGreaterThan(1);
  });

  it("writes its own cloudflared settings file and a pid file, and removes the pid file on stop", async () => {
    const d = mkdtempSync(join(tmpdir(), "sapps-tunnel-"));
    try {
      const pidFile = join(d, "cf.pid");
      const configFile = join(d, "cf.yml");
      writeFileSync(pidFile, String(process.pid)); // a stale pid that is not cloudflared: must be left alone
      const sup = new TunnelSupervisor({
        cloudflaredPath: "x", localPort: 4100, pidFile, configFile, check: async () => true, dnsReady: async () => true,
        spawnFn: () => asChild(new FakeChild()),
      });
      sup.start();
      expect(readFileSync(configFile, "utf8")).toBe(QUICK_TUNNEL_CONFIG);
      expect(readFileSync(pidFile, "utf8")).toBe("4242");
      await sup.stop();
      expect(existsSync(pidFile)).toBe(false);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  // A fake cloudflared that fails the way the real one did on 2026-12-14: one line, then exit 1.
  const RATE_LIMITED = "ERR Error unmarshaling QuickTunnel response: quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed\n";
  const NO_DNS = "ERR failed to request quick Tunnel: Post \"https://api.trycloudflare.com/tunnel\": dial tcp: lookup api.trycloudflare.com: no such host\n";
  function failing(line: string, opts: { rateLimitWaitMs?: number } = {}) {
    const spawnedAt: number[] = [];
    const sup = new TunnelSupervisor({
      cloudflaredPath: "x", localPort: 4100, check: async () => true, dnsReady: async () => true, backoffMs: { initial: 40, max: 160 }, ...opts,
      spawnFn: () => {
        spawnedAt.push(Date.now());
        const c = new FakeChild();
        setTimeout(() => { c.say(line); c.emit("exit", 1); }, 5);
        return asChild(c);
      },
    });
    return { sup, spawnedAt };
  }

  it("after a 429 it is DOWN with reason rate_limited, waits rateLimitWaitMs, then tries again", async () => {
    const { sup, spawnedAt } = failing(RATE_LIMITED, { rateLimitWaitMs: 400 }); live.push(sup);
    sup.start();
    await until(() => sup.getStatus().state === "down");
    const s = sup.getStatus();
    expect(s.reason).toBe("rate_limited");
    expect(s.lastError).toMatch(/429/);
    const next = Date.parse(s.nextAttemptAt!) - Date.now();
    expect(next).toBeGreaterThan(300);
    expect(next).toBeLessThanOrEqual(400);
    await sleep(250); // the normal backoff (40 ms) has passed: still only one attempt
    expect(spawnedAt.length).toBe(1);
    await until(() => spawnedAt.length === 2, 2_000);
    expect(spawnedAt[1]! - spawnedAt[0]!).toBeGreaterThanOrEqual(390);
    expect(spawnedAt[1]! - spawnedAt[0]!).toBeLessThan(1_000);
  });

  it("after a DNS failure it is DOWN with reason no_internet and retries on the normal backoff (40, 80, 160 ms)", async () => {
    const { sup, spawnedAt } = failing(NO_DNS); live.push(sup);
    sup.start();
    await until(() => spawnedAt.length === 4, 3_000);
    const gaps = spawnedAt.slice(1).map((t, i) => t - spawnedAt[i]!);
    // Each gap is the backoff plus the 5 ms the fake runs; doubling, capped at 160.
    expect(gaps[0]).toBeGreaterThanOrEqual(40); expect(gaps[0]).toBeLessThan(80);
    expect(gaps[1]).toBeGreaterThanOrEqual(80); expect(gaps[1]).toBeLessThan(160);
    expect(gaps[2]).toBeGreaterThanOrEqual(160); expect(gaps[2]).toBeLessThan(320);
    await until(() => sup.getStatus().state === "down");
    expect(sup.getStatus().reason).toBe("no_internet");
    expect(sup.getStatus().nextAttemptAt).not.toBeNull();
  });

  it("backs off when cloudflared keeps dying and does not leak a restart after stop()", async () => {
    const h = harness(); live.push(h.sup);
    h.sup.start();
    h.children[0]!.emit("exit", 1);
    await until(() => h.children.length === 2);
    h.children[1]!.emit("exit", 1);
    await until(() => h.children.length === 3);
    await h.sup.stop();
    await sleep(100);
    expect(h.children.length).toBe(3);
    expect(h.children[2]!.killed).toBe(true);
  });
});

const network = (): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0/ws"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});

describe("Seednode with a tunnel", () => {
  const dirs: string[] = [];
  const seeds: Seednode[] = [];
  afterEach(async () => { while (seeds.length) await seeds.pop()!.stop(); while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

  it("announces the tunnel address with the peer id, follows a new name, and reports health on 127.0.0.1 and in a file", async () => {
    const d = mkdtempSync(join(tmpdir(), "sapps-tunnel-")); dirs.push(d);
    const children: FakeChild[] = [];
    const seen: string[][] = [];
    const statusFile = join(d, "status", "health.json");
    const seed = await startSeednode({
      seednodeId: "seed-1", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: "correct horse battery staple", createKeyIfMissing: true, network: network(),
      tunnel: { cloudflaredPath: "x", spawnFn: () => { const c = new FakeChild(); children.push(c); return asChild(c); }, check: async () => true, dnsReady: async () => true, backoffMs: { initial: 10, max: 20 } },
      health: { port: 0, statusFile }, onAddrsChange: (a) => seen.push(a),
    });
    seeds.push(seed);
    const id = seed.node.peerId.toString();
    expect(seed.addrs).toEqual([]);
    expect(seed.tunnelStatus()?.state).toBe("starting");
    children[0]!.say("https://one-one.trycloudflare.com\n");
    await until(() => seed.addrs.length === 1);
    expect(seed.addrs).toEqual([`/dns4/one-one.trycloudflare.com/tcp/443/tls/ws/p2p/${id}`]);

    const get = (host: string) => new Promise<{ status: number; json(): Promise<unknown> }>((ok, fail) => {
      httpGet({ host: "127.0.0.1", port: seed.healthPort!, path: "/health", headers: { host } }, (res) => {
        let s = ""; res.on("data", (c) => (s += c)); res.on("end", () => ok({ status: res.statusCode ?? 0, json: async () => JSON.parse(s) as unknown }));
      }).on("error", fail);
    });
    const ok = await get(`127.0.0.1:${seed.healthPort}`);
    const body = (await ok.json()) as { overall: string; address: string; tunnel: TunnelStatus };
    expect(body.overall).toBe("ok");
    expect(body.address).toContain("one-one.trycloudflare.com");
    expect(JSON.stringify(body)).not.toMatch(/correct horse|keys/);
    expect((await get("evil.example.com")).status).toBe(404);
    const codeFile = join(d, "status", "connection-code.txt");
    const first = readFileSync(codeFile, "utf8").trim();
    expect(first).toBe(joinCodeFromAddrs(seed.did, seed.addrs));
    expect(parseJoinCode(first).host).toBe("one-one.trycloudflare.com");
    expect(JSON.parse(readFileSync(statusFile, "utf8")).joinCode).toBe(first);
    expect(first).not.toMatch(/correct horse/);
    expect(JSON.parse(readFileSync(statusFile, "utf8")).overall).toBe("ok");

    children[0]!.emit("exit", 1);
    expect(seed.addrs).toEqual([]);
    const down = (await (await get(`127.0.0.1:${seed.healthPort}`)).json()) as { overall: string };
    expect(down.overall).toBe("down");
    await until(() => children.length === 2);
    children[1]!.say("https://two-two.trycloudflare.com\n");
    await until(() => seed.addrs.length === 1);
    expect(seed.addrs[0]).toBe(`/dns4/two-two.trycloudflare.com/tcp/443/tls/ws/p2p/${id}`);
    expect(seen.at(-1)).toEqual(seed.addrs);
    expect(JSON.parse(readFileSync(statusFile, "utf8")).tunnel.host).toBe("two-two.trycloudflare.com");
    expect(parseJoinCode(readFileSync(codeFile, "utf8")).host).toBe("two-two.trycloudflare.com"); // a new name gives a new code in the same file
  });

  it("keeps running when the health port is busy, and the status file says stopped after stop()", async () => {
    const d = mkdtempSync(join(tmpdir(), "sapps-tunnel-")); dirs.push(d);
    const blocker = createServer().listen(0, "127.0.0.1");
    await new Promise((r) => blocker.once("listening", r));
    const busy = (blocker.address() as { port: number }).port;
    const errors: string[] = [];
    const statusFile = join(d, "status", "health.json");
    try {
      const seed = await startSeednode({
        seednodeId: "s", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: "correct horse battery staple", createKeyIfMissing: true, network: network(),
        health: { port: busy, statusFile }, onError: (e) => errors.push(String(e)),
      });
      expect(seed.healthPort).toBeNull();
      expect(errors.join()).toMatch(/EADDRINUSE/);
      expect(JSON.parse(readFileSync(statusFile, "utf8")).overall).toBe("ok"); // no tunnel: own address
      await seed.stop();
      expect(JSON.parse(readFileSync(statusFile, "utf8")).overall).toBe("stopped");
    } finally {
      blocker.close();
    }
  });

  it("health says down with the reason and the next try while Cloudflare refuses, and stop() does not wait for that try", async () => {
    const d = mkdtempSync(join(tmpdir(), "sapps-tunnel-")); dirs.push(d);
    const seed = await startSeednode({
      seednodeId: "s", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: "correct horse battery staple", createKeyIfMissing: true, network: network(),
      tunnel: {
        cloudflaredPath: "x", check: async () => true, dnsReady: async () => true,
        spawnFn: () => { const c = new FakeChild(); setTimeout(() => { c.say("ERR quick tunnel provisioning failed with status 429\n"); c.emit("exit", 1); }, 5); return asChild(c); },
      },
      health: { port: 0 },
    });
    await until(() => seed.tunnelStatus()?.state === "down");
    const res = await new Promise<string>((ok, fail) => {
      httpGet({ host: "127.0.0.1", port: seed.healthPort!, path: "/health" }, (r) => { let s = ""; r.on("data", (c) => (s += c)); r.on("end", () => ok(s)); }).on("error", fail);
    });
    const report = JSON.parse(res) as { overall: string; tunnel: TunnelStatus };
    expect(report.overall).toBe("down");
    expect(report.tunnel.reason).toBe("rate_limited");
    expect(Date.parse(report.tunnel.nextAttemptAt!) - Date.now()).toBeGreaterThan(60_000); // the default 2 min wait
    const t = Date.now();
    await seed.stop();
    expect(Date.now() - t).toBeLessThan(5_000);
  });

  it("refuses a tunnel without a local plain ws listener", async () => {
    const d = mkdtempSync(join(tmpdir(), "sapps-tunnel-")); dirs.push(d);
    await expect(startSeednode({
      seednodeId: "s", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: "correct horse battery staple", createKeyIfMissing: true,
      network: { ...network(), listenAddrs: ["/ip4/127.0.0.1/tcp/0"] }, tunnel: { cloudflaredPath: "x" },
    })).rejects.toBeInstanceOf(SeednodeAnnounceError);
  });

  it("reads tunnel and health from the config file, and needs a cloudflared path", async () => {
    const d = mkdtempSync(join(tmpdir(), "sapps-tunnel-")); dirs.push(d);
    const file = join(d, "seednode.json");
    writeFileSync(file, JSON.stringify({ seednodeId: "s", dataDir: "./data", keystoreDir: "./keys", network: network(), tunnel: { mode: "quick" }, health: { port: 0, statusFile: "./status/h.json" } }));
    const cfg = loadSeednodeConfig(file);
    expect(cfg.tunnel).toEqual({ mode: "quick" });
    expect(cfg.health).toEqual({ port: 0, statusFile: join(d, "status", "h.json") });
    await expect(runSeednode(cfg, { SAPPS_KS_PASS: "correct horse battery staple" })).rejects.toBeInstanceOf(InvalidSeednodeConfig);
  });

  it("refuses tunnel together with announceAddrs", async () => {
    const d = mkdtempSync(join(tmpdir(), "sapps-tunnel-")); dirs.push(d);
    await expect(startSeednode({
      seednodeId: "s", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: "correct horse battery staple", createKeyIfMissing: true, network: network(),
      tunnel: { cloudflaredPath: "x" }, announceAddrs: ["/dns4/a.example.com/tcp/443/tls/ws"],
    })).rejects.toBeInstanceOf(SeednodeAnnounceError);
  });
});
