// Quick-tunnel supervisor with a fake cloudflared: URL parsing, backoff, re-announce on a new name, DOWN when the child dies, health JSON.
import { EventEmitter } from "node:events";
import { createServer, get as httpGet } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { P2PCoreConfig } from "@sapps/p2p-core";
import { backoffDelay, cloudflaredArgs, isSeednodeReply, parseQuickTunnelHost, TunnelSupervisor, type ChildLike, type TunnelStatus } from "../src/tunnel.js";
import { startSeednode, SeednodeAnnounceError, type Seednode } from "../src/seednode.js";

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

  it("waits RATE_LIMIT_WAIT_MS before asking again after Cloudflare said 429", async () => {
    const h = harness(); live.push(h.sup);
    h.sup.start();
    h.children[0]!.say("ERR Error unmarshaling QuickTunnel response: quick tunnel provisioning failed with status 429\n");
    h.children[0]!.emit("exit", 1);
    expect(h.sup.getStatus().state).toBe("down");
    expect(h.sup.getStatus().lastError).toMatch(/429/);
    await sleep(150); // normal backoff here is 10 ms
    expect(h.children.length).toBe(1);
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

  it("refuses tunnel together with announceAddrs", async () => {
    const d = mkdtempSync(join(tmpdir(), "sapps-tunnel-")); dirs.push(d);
    await expect(startSeednode({
      seednodeId: "s", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: "correct horse battery staple", createKeyIfMissing: true, network: network(),
      tunnel: { cloudflaredPath: "x" }, announceAddrs: ["/dns4/a.example.com/tcp/443/tls/ws"],
    })).rejects.toBeInstanceOf(SeednodeAnnounceError);
  });
});
