// TASK-P2P-150 / KR kb35c1fdb: a REAL headless Chromium loads the bundled browser client, dials the
// Seednode over WebSocket, reaches the Hub through the circuit relay and signs in with its DID.
//
// The Hub listens on nothing: its only address is its slot on the Seednode, so the browser has no direct
// path to it. Seednode and Hub run in Node here. If Chromium cannot launch, the test fails; it never
// falls back to a Node client.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { build } from "esbuild";
import { chromium, type Browser } from "playwright-core";
import { createEventBus } from "../src/messaging/bus.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "../src/identity/did.js";
import type { P2PCoreConfig } from "../src/config.js";
import { AuthSessions, registerAuthHandler } from "../src/network/clientAuth.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { waitForRelayReservation } from "../src/network/relay.js";

const ROOT = path.resolve(__dirname, "..");

const network = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: [], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "client",
  natTimeouts: { stunMs: 300, turnMs: 100, seednodeMs: 5_000 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 60_000,
  dhtQueryTimeoutMs: 500, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

type Page = {
  evaluate: <T>(fn: (...a: never[]) => T | Promise<T>, arg?: unknown) => Promise<T>;
  goto: (url: string) => Promise<unknown>;
  on: (event: string, fn: (e: unknown) => void) => void;
};
type RunResult = { token: string; relayed: { remote: string; addr: string; limited: boolean }[]; webrtc: boolean; webrtcError: string };

let seed: HubNode;
let hub: HubNode;
let hubDid: string;
let seedAddr: string;
let server: http.Server;
let pageUrl: string;
let browser: Browser;
let clientDid: string | null = null;
const allowed = new Set<string>();
const sessions = new AuthSessions();
const pageErrors: string[] = [];

beforeAll(async () => {
  // The bundle is made in memory from the page script and the browser entry only.
  const out = await build({
    entryPoints: [path.join(ROOT, "tests/browser/clientPage.ts")],
    bundle: true, write: false, platform: "browser", format: "esm", logLevel: "silent",
    alias: { "@sapps/shared-schemas": path.resolve(ROOT, "../shared-schemas/src/index.ts") },
  });
  const js = out.outputFiles[0]!.text;
  server = http.createServer((req, res) => {
    if (req.url === "/client.js") res.writeHead(200, { "content-type": "text/javascript" }).end(js);
    else res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><script type="module" src="/client.js"></script>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  pageUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  // Seednode: relay server with a WebSocket listener a browser can dial.
  seed = await createNode(network({ listenAddrs: ["/ip4/127.0.0.1/tcp/0/ws"], dhtMode: "server" }), { relayServer: {} });
  await startNode(seed, createEventBus());
  seedAddr = seed.getMultiaddrs().map((a) => a.toString()).find((a) => a.includes("/ws"))!;

  // Hub: no listen address, only a slot on the Seednode.
  const hubSigner = keyPairSigner(generateKeyPair());
  hubDid = publicKeyToDID(hubSigner.publicKey);
  hub = await createNode(network({ seednodeEndpoints: [seedAddr] }), { identity: hubSigner, reserveOnSeednodes: true });
  await startNode(hub, createEventBus());
  await waitForRelayReservation(hub, 5_000);
  await registerAuthHandler(hub, hubSigner, { allow: () => allowed, sessions });

  browser = await chromium.launch({ headless: true });
}, 90_000);

afterAll(async () => {
  await browser?.close().catch(() => {});
  if (hub) await stopNode(hub);
  if (seed) await stopNode(seed);
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

describe("a real browser reaches a Hub through the Seednode", () => {
  it("the Hub has no direct address, only the relay slot", () => {
    const addrs = hub.getMultiaddrs().map((a) => a.toString());
    expect(addrs.length).toBeGreaterThan(0);
    expect(addrs.every((a) => a.includes("/p2p-circuit"))).toBe(true);
  });

  it("loads the bundle, dials the Seednode over WebSocket, signs in over the relay and gets a token bound to its DID", async () => {
    const context = await browser.newContext();
    const page = (await context.newPage()) as unknown as Page;
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    await page.goto(pageUrl);

    clientDid = await page.evaluate(async () => (globalThis as unknown as { sapps: { init(): Promise<string> } }).sapps.init());
    expect(clientDid).toMatch(/^did:key:z/);
    allowed.add(clientDid);

    const arg = { seedAddr, hubId: hub.peerId.toString(), hubDid, webrtcTimeoutMs: 8_000 };
    const result = await page.evaluate(async (a) => (globalThis as unknown as { sapps: { run(x: unknown): Promise<RunResult> } }).sapps.run(a), arg as never);

    expect(pageErrors).toEqual([]);
    expect(result.token).toMatch(/^[0-9a-f]{64}$/);
    // The Hub issued it to this browser's DID and to nobody else.
    expect(sessions.check(result.token, clientDid)).toBe(true);
    expect(sessions.check(result.token, hubDid)).toBe(false);
    // The browser's Hub connection ran through the relay (limited, /p2p-circuit), not a direct address.
    const toHub = result.relayed.find((c) => c.remote === hub.peerId.toString());
    expect(toHub?.addr).toContain("/p2p-circuit");
    expect(toHub?.limited).toBe(true);
    // The Hub saw one client connection arriving through the Seednode.
    expect(hub.getConnections().some((c) => c.remoteAddr.toString().includes("/p2p-circuit") || c.remoteAddr.toString().includes("/webrtc"))).toBe(true);
    // WebRTC upgrade is a bonus; record what happened.
    console.log(`webrtc upgrade: ${result.webrtc}${result.webrtcError ? ` (${result.webrtcError.slice(0, 120)})` : ""}`);
    await page.evaluate(async () => (globalThis as unknown as { sapps: { stop(): Promise<void> } }).sapps.stop());
    await context.close();
  }, 60_000);

  it("a browser whose DID is not on the allow list is refused", async () => {
    const context = await browser.newContext();
    const page = (await context.newPage()) as unknown as Page;
    await page.goto(pageUrl);
    await page.evaluate(async () => (globalThis as unknown as { sapps: { init(): Promise<string> } }).sapps.init());
    const arg = { seedAddr, hubId: hub.peerId.toString(), hubDid, webrtcTimeoutMs: 100 };
    const message = await page.evaluate(async (a) => {
      try {
        await (globalThis as unknown as { sapps: { run(x: unknown): Promise<unknown> } }).sapps.run(a);
        return "signed in";
      } catch (e) {
        return String(e);
      }
    }, arg as never);
    expect(message).toContain("AuthError(refused)");
    await context.close();
  }, 60_000);
});
