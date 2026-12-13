// The real-network script's parts: argument parsing, JSON-line output, key file, Hub config, and the page server's /ice gate.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHubRealnetConfig, loadOrCreateKeyFile, makeReporter, parseRealnetArgs, RealnetUsageError, reportFinal } from "../scripts/realnetLib.js";
import { startPageServer, type PageServer } from "../scripts/realnetPageServer.js";
import { publicKeyToDID } from "../src/identity/did.js";

const dirs: string[] = [];
let page: PageServer | null = null;
afterEach(async () => {
  await page?.close();
  page = null;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sapps-realnet-"));
  dirs.push(d);
  return d;
};

const SEED = "/dns4/seed.daup.co.za/tcp/443/tls/ws/p2p/12D3KooWabc";
const HUB = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";

describe("argument parsing", () => {
  it("reads a client run and defaults", () => {
    const a = parseRealnetArgs(["client", "--seed", SEED, "--hub-did", HUB]);
    expect(a).toMatchObject({ mode: "client", seed: SEED, hubDid: HUB, relayOnly: false, requireWebrtc: false, turn: false, keyFile: ".realnet/client.key.json", webrtcTimeoutMs: 30_000 });
  });
  it("--relay-only implies a required WebRTC upgrade; -- is skipped", () => {
    const a = parseRealnetArgs(["--", "client", "--seed", SEED, "--hub-did", HUB, "--relay-only", "--turn", "--webrtc-timeout-ms", "5000"]);
    expect(a).toMatchObject({ relayOnly: true, requireWebrtc: true, turn: true, webrtcTimeoutMs: 5_000 });
  });
  it("hub needs --config; client needs --seed and a did:key", () => {
    expect(parseRealnetArgs(["hub", "--config", "h.json"]).keyFile).toBe(".realnet/hub.key.json");
    expect(() => parseRealnetArgs(["hub"])).toThrow(RealnetUsageError);
    expect(() => parseRealnetArgs(["client", "--hub-did", HUB])).toThrow(/--seed/);
    expect(() => parseRealnetArgs(["client", "--seed", SEED, "--hub-did", "did:web:x"])).toThrow(/did:key/);
  });
  it("refuses an unknown mode, an unknown flag, a missing value and a bad number", () => {
    expect(() => parseRealnetArgs([])).toThrow(/one of/);
    expect(() => parseRealnetArgs(["nope"])).toThrow(/one of/);
    expect(() => parseRealnetArgs(["did", "--wat"])).toThrow(/unknown argument/);
    expect(() => parseRealnetArgs(["client", "--seed"])).toThrow(/needs a value/);
    expect(() => parseRealnetArgs(["client", "--seed", SEED, "--hub-did", HUB, "--webrtc-timeout-ms", "5"])).toThrow(/between/);
    expect(() => parseRealnetArgs(["page", "--port", "99999"])).toThrow(/--port/);
  });
});

describe("JSON-line output", () => {
  it("writes one parseable object per stage with the elapsed time, and a final line", () => {
    const lines: string[] = [];
    let clock = 1_000;
    const { report, elapsed } = makeReporter((l) => lines.push(l), () => clock);
    report("start", { mode: "client" });
    clock += 250;
    report("signin_relay", { ok: true, skipped: undefined });
    clock += 50;
    reportFinal(report, elapsed, true);
    const rows = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toEqual([{ stage: "start", t: 0, mode: "client" }, { stage: "signin_relay", t: 250, ok: true }, { stage: "final", t: 300, pass: true, totalMs: 300 }]);
    expect(lines.every((l) => !l.includes("\n"))).toBe(true);
  });
  it("drops fields that look like secrets", () => {
    const lines: string[] = [];
    const { report } = makeReporter((l) => lines.push(l));
    report("turn_credentials", { ok: true, credential: "c", username: "u", token: "t", apiSecret: "s", privateKey: "k", servers: 2 });
    expect(JSON.parse(lines[0]!)).toMatchObject({ stage: "turn_credentials", ok: true, servers: 2 });
    expect(Object.keys(JSON.parse(lines[0]!))).toEqual(["stage", "t", "ok", "servers"]);
  });
  it("a failed final carries the reason", () => {
    const lines: string[] = [];
    const { report, elapsed } = makeReporter((l) => lines.push(l));
    reportFinal(report, elapsed, false, "boom");
    expect(JSON.parse(lines[0]!)).toMatchObject({ stage: "final", pass: false, reason: "boom" });
  });
});

describe("key file", () => {
  it("is made once, keeps the same DID after, and is never overwritten", () => {
    const f = join(tmp(), "sub", "k.json");
    const first = loadOrCreateKeyFile(f);
    expect(first.created).toBe(true);
    const again = loadOrCreateKeyFile(f);
    expect(again.created).toBe(false);
    expect(publicKeyToDID(again.signer.publicKey)).toBe(publicKeyToDID(first.signer.publicKey));
    if (process.platform !== "win32") expect(statSync(f).mode & 0o077).toBe(0);
  });
  it("refuses a file that is not a key file and leaves it alone", () => {
    const f = join(tmp(), "k.json");
    writeFileSync(f, JSON.stringify({ privateKey: "nope" }));
    expect(() => loadOrCreateKeyFile(f)).toThrow(/not a realnet key file/);
    expect(readFileSync(f, "utf8")).toContain("nope");
  });
});

describe("hub config", () => {
  const network = (seednodeEndpoints: string[]) => ({
    listenAddrs: [], bootstrapPeers: [], iceServers: [], seednodeEndpoints, dhtMode: "client",
    natTimeouts: { stunMs: 3000, turnMs: 5000, seednodeMs: 10000 }, bootstrapTimeoutMs: 5000, reconnectIntervalMs: 30000,
    dhtQueryTimeoutMs: 10000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5000, maxDelayMs: 3600000, maxAttempts: 48 },
  });
  it("reads clientAllow and defaults the keepalive; needs the Seednode address", () => {
    const f = join(tmp(), "hub.json");
    writeFileSync(f, JSON.stringify({ network: network([SEED]), clientAllow: [HUB] }));
    expect(loadHubRealnetConfig(f)).toMatchObject({ clientAllow: [HUB], keepaliveMs: 25_000 });
    writeFileSync(f, JSON.stringify({ network: network([]) }));
    expect(() => loadHubRealnetConfig(f)).toThrow(/seednodeEndpoints/);
    writeFileSync(f, JSON.stringify({ network: network([SEED]), clientAllow: ["did:web:x"] }));
    expect(() => loadHubRealnetConfig(f)).toThrow(RealnetUsageError);
  });
});

describe("page server", () => {
  const ENV = { CF_TURN_KEY_ID: "key123", CF_TURN_API_TOKEN: "tok" };
  it("serves the page and bundle, and gives TURN credentials only with the token", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ iceServers: [{ urls: "turn:t", username: "u", credential: "c" }] }), { status: 201 }));
    page = await startPageServer({ port: 0, env: ENV, fetch: f as unknown as typeof fetch, token: "right-token" });
    const base = `http://127.0.0.1:${page.port}`;
    expect(await (await fetch(`${base}/`)).text()).toContain("sApps real-network test");
    const js = await (await fetch(`${base}/client.js`)).text();
    expect(js.length).toBeGreaterThan(10_000);
    expect(js).not.toContain("better-sqlite3");
    expect((await fetch(`${base}/ice`)).status).toBe(401);
    expect((await fetch(`${base}/ice`, { headers: { "x-realnet-token": "wrong-token!" } })).status).toBe(401);
    expect(f).not.toHaveBeenCalled();
    const ok = await fetch(`${base}/ice`, { headers: { "x-realnet-token": "right-token" } });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { iceServers: unknown[] }).iceServers).toHaveLength(1);
    expect((await fetch(`${base}/other`)).status).toBe(404);
  }, 30_000);
  it("answers 502 with the reason, not the credentials, when Cloudflare fails", async () => {
    page = await startPageServer({ port: 0, env: ENV, fetch: (async () => new Response("no", { status: 403 })) as unknown as typeof fetch, token: "t0ken" });
    const r = await fetch(`http://127.0.0.1:${page.port}/ice`, { headers: { "x-realnet-token": "t0ken" } });
    expect(r.status).toBe(502);
    const text = await r.text();
    expect(text).toContain("403");
    expect(text).not.toContain("key123");
  }, 30_000);
});
