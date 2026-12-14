// Real-network test kit (milestone k69c8fe1e). Run with tsx from packages/p2p-core:
//   pnpm.cmd exec tsx scripts/realnet.ts hub    --config ./realnet-hub.json [--turn]
//   pnpm.cmd exec tsx scripts/realnet.ts client --seed <seednode addr> --hub-did <did> [--relay-only] [--turn]
//   pnpm.cmd exec tsx scripts/realnet.ts control --seed <addr> --hub-did <did> --host-did <did> --service hub|seednode --runs 3   (see packages/seednode/deploy/windows/SERVICES.md)
//   pnpm.cmd exec tsx scripts/realnet.ts did
//   pnpm.cmd exec tsx scripts/realnet.ts page   [--turn]
// Output is one JSON object per line, one per stage. `client` ends with a `final` line and exits 0 only on a pass.
// TURN: CF_TURN_KEY_ID and CF_TURN_API_TOKEN from the environment or a gitignored .env file in this directory. Never printed.
import { existsSync, readFileSync } from "node:fs";
import { publicKeyToDID } from "../src/identity/did.js";
import { createEventBus } from "../src/messaging/bus.js";
import { AuthSessions, registerAuthHandler } from "../src/network/clientAuth.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { waitForRelayReservation } from "../src/network/relay.js";
import { startKeepalive, type PingService } from "../src/network/keepalive.js";
import { describeIceServers, fetchCloudflareIceServers, TurnCredentialsError, type IceServer } from "../src/network/turn.js";
import type { P2PCoreConfig } from "../src/config.js";
import { installNodeIceDebug } from "./realnetIceNode.js";
import { runClientFlow } from "./realnetFlow.js";
import { abs, loadHubRealnetConfig, loadOrCreateKeyFile, makeReporter, parseRealnetArgs, RealnetUsageError, reportFinal, type RealnetArgs } from "./realnetLib.js";
import { startPageServer } from "./realnetPageServer.js";
import { runControl } from "./realnetControl.js";

/** KEY=VALUE lines from ./.env fill in variables that are not already set. */
function loadDotEnv(path = ".env"): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
  }
}

const out = (line: string) => process.stdout.write(`${line}\n`);

const clientNetwork = (iceServers: IceServer[], relayOnly: boolean): P2PCoreConfig => ({
  listenAddrs: [], bootstrapPeers: [], iceServers, seednodeEndpoints: [], dhtMode: "client",
  natTimeouts: { stunMs: 3_000, turnMs: 5_000, seednodeMs: 10_000 }, bootstrapTimeoutMs: 1_000, reconnectIntervalMs: 60_000,
  dhtQueryTimeoutMs: 5_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...(relayOnly ? { iceTransportPolicy: "relay" as const } : {}),
});

async function iceFor(args: RealnetArgs, report: ReturnType<typeof makeReporter>["report"], ttlSeconds: number): Promise<IceServer[]> {
  if (!args.turn) return [];
  const servers = await fetchCloudflareIceServers(process.env, { ttlSeconds });
  report("turn_credentials", { ok: true, ...describeIceServers(servers) });
  return servers;
}

async function runClient(args: RealnetArgs): Promise<number> {
  const { report, elapsed } = makeReporter(out);
  const { signer } = loadOrCreateKeyFile(abs(args.keyFile));
  report("start", { mode: "client", node: process.version, platform: process.platform, relayOnly: args.relayOnly, turn: args.turn, did: publicKeyToDID(signer.publicKey) });
  let node: HubNode | null = null;
  try {
    if (args.debugIce) await installNodeIceDebug(report, "node-client");
    const ice = await iceFor(args, report, 3_600);
    node = await createNode(clientNetwork(ice, args.relayOnly), { identity: signer });
    await startNode(node, createEventBus());
    const pass = await runClientFlow({
      node, signer, seedAddr: args.seed!, hubDid: args.hubDid!, relayOnly: args.relayOnly, requireWebrtc: args.requireWebrtc,
      seedTimeoutMs: args.seedTimeoutMs, signInTimeoutMs: args.signInTimeoutMs, webrtcTimeoutMs: args.webrtcTimeoutMs, report,
    });
    reportFinal(report, elapsed, pass);
    return pass ? 0 : 1;
  } catch (error) {
    reportFinal(report, elapsed, false, error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    if (node) await stopNode(node).catch(() => {});
  }
}

async function runHub(args: RealnetArgs): Promise<void> {
  const { report } = makeReporter(out);
  const config = loadHubRealnetConfig(abs(args.configPath!));
  const { signer, created } = loadOrCreateKeyFile(abs(args.keyFile));
  const did = publicKeyToDID(signer.publicKey);
  if (args.debugIce) await installNodeIceDebug(report, "hub");
  const ice = await iceFor(args, report, 86_400);
  const network: P2PCoreConfig = { ...config.network, iceServers: [...config.network.iceServers, ...ice] };
  const node = await createNode(network, { identity: signer, reserveOnSeednodes: true });
  report("start", { mode: "hub", did, peerId: node.peerId.toString(), keyCreated: created, seednode: network.seednodeEndpoints, turn: args.turn, allowed: config.clientAllow.length });
  await startNode(node, createEventBus(), { relayCheckMs: config.relayCheckMs });
  const seedId = /\/p2p\/([^/]+)$/.exec(network.seednodeEndpoints[0]!)?.[1] ?? "";
  node.addEventListener("peer:connect", (e) => report("peer_connect", { peer: e.detail.toString(), seednode: e.detail.toString() === seedId }));
  node.addEventListener("peer:disconnect", (e) => report("peer_disconnect", { peer: e.detail.toString(), seednode: e.detail.toString() === seedId }));
  const relayAddrs = await waitForRelayReservation(node, 60_000);
  report("relay_reservation", { ok: true, addrs: relayAddrs.length });
  const allow = new Set(config.clientAllow);
  const sessions = new AuthSessions();
  await registerAuthHandler(node, signer, { allow: () => allow, sessions, onError: (e) => report("auth_error", { error: e instanceof Error ? e.message : String(e) }) });
  report("hub_ready", { did, peerId: node.peerId.toString(), hint: `client: --hub-did ${did}` });

  // Cloudflare may close an idle WebSocket. Ping the Seednode to keep it busy, and log every minute whether the slot is still held.
  // The Seednode slot itself is renewed by createNode/startNode (relay.ts keepRelayReservations).
  const ping = (node.services as { ping?: PingService }).ping;
  const seedConn = () => node.getConnections().find((c) => c.remotePeer.toString() === seedId && !c.remoteAddr.toString().includes("/p2p-circuit"));
  if (config.keepaliveMs > 0 && ping) {
    startKeepalive(ping, seedConn, {
      intervalMs: config.keepaliveMs,
      onError: (e, failures) => report("keepalive_failed", { failures, error: e instanceof Error ? e.message : String(e) }),
    });
  }
  setInterval(() => report("heartbeat", { seednodeConnected: seedConn() !== undefined, relayAddrs: node.getMultiaddrs().filter((a) => a.toString().includes("/p2p-circuit")).length, connections: node.getConnections().length }), 60_000).unref();

  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await stopNode(node);
}

async function main(): Promise<number> {
  loadDotEnv();
  const args = parseRealnetArgs(process.argv.slice(2));
  if (args.mode === "client") return runClient(args);
  if (args.mode === "control") return runControl(args, loadOrCreateKeyFile(abs(args.keyFile)).signer, makeReporter(out).report);
  if (args.mode === "did") {
    const { signer } = loadOrCreateKeyFile(abs(args.keyFile));
    out(JSON.stringify({ stage: "did", did: publicKeyToDID(signer.publicKey) }));
    return 0;
  }
  if (args.mode === "page") {
    const page = await startPageServer({ port: args.port, env: process.env });
    out(JSON.stringify({ stage: "page", listening: page.url, openThrough: `https://<your page hostname>/#t=${page.token}`, note: "the #t= part lets the page fetch TURN credentials; keep it private" }));
    await new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    await page.close();
    return 0;
  }
  await runHub(args);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    const known = error instanceof RealnetUsageError || error instanceof TurnCredentialsError;
    process.stderr.write(`${known ? "" : "unexpected error: "}${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  },
);
