// sapps-hostd end to end on loopback: a relay (the Seednode role), the host agent with a fake executor, and a controller that
// has no direct path to the agent. A real signed restart goes over the relay; ControlDone comes before the restart runs.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "../src/messaging/bus.js";
import type { P2PCoreConfig } from "../src/config.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "../src/identity/did.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { ControlError, sendControl, type LifecycleExecutor } from "../src/network/control.js";
import { fetchStatus } from "../src/network/status.js";
import { HostdConfigSchema, startHostd, type Hostd } from "../src/host/hostd.js";
import { hubPeerId } from "../scripts/realnetFlow.js";

const network = (over: Partial<P2PCoreConfig> = {}): P2PCoreConfig => ({
  listenAddrs: [], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "client",
  natTimeouts: { stunMs: 300, turnMs: 100, seednodeMs: 5_000 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 60_000,
  dhtQueryTimeoutMs: 500, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
  ...over,
});

let dir: string;
let seed: HubNode;
let client: HubNode;
let hostd: Hostd;
let hostAddr: string;
const controller = keyPairSigner(generateKeyPair());
const stranger = keyPairSigner(generateKeyPair());
const events: Array<{ at: number; what: string }> = [];
const calls: string[] = [];
const executor: LifecycleExecutor = {
  start: async (s) => { calls.push(`start:${s}`); },
  stop: async (s) => { calls.push(`stop:${s}`); },
  restart: async (s) => { events.push({ at: Date.now(), what: `restart:${s}` }); calls.push(`restart:${s}`); },
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "sapps-hostd-"));
  seed = await createNode(network({ listenAddrs: ["/ip4/127.0.0.1/tcp/0"], dhtMode: "server" }), { relayServer: { durationLimitMs: 60_000 } });
  await startNode(seed, createEventBus());
  const seedAddr = seed.getMultiaddrs().map((a) => a.toString()).find((a) => a.includes("/tcp/"))!;

  const config = HostdConfigSchema.parse({
    network: network({ seednodeEndpoints: [seedAddr] }),
    controlAllow: [publicKeyToDID(controller.publicKey)],
    statusAllow: [publicKeyToDID(controller.publicKey)],
    services: { hub: "sapps-hub", seednode: "sapps-seednode" },
    auditFile: join(dir, "audit", "hostd.jsonl"), keyFile: join(dir, "k.json"), actionDelayMs: 300, relayCheckMs: 1_000, keepaliveMs: 0,
  });
  const hostSigner = keyPairSigner(generateKeyPair());
  hostd = await startHostd(config, { signer: hostSigner, executor });
  hostAddr = `${seedAddr}/p2p-circuit/p2p/${hubPeerId(hostd.did)}`;
  client = await createNode(network({ seednodeEndpoints: [seedAddr] }), { identity: controller });
  await startNode(client, createEventBus());
}, 60_000);

afterAll(async () => {
  if (client) await stopNode(client);
  if (hostd) await hostd.stop();
  if (seed) await stopNode(seed);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("sapps-hostd over the relay", () => {
  it("the agent has no direct address: only a circuit address on the Seednode", () => {
    expect(hostd.node.getMultiaddrs().every((a) => a.toString().includes("/p2p-circuit"))).toBe(true);
  });

  it("a signed restart arrives; ControlDone comes BEFORE the restart runs; one audit row", async () => {
    const target = { did: hostd.did, addrs: [hostAddr] };
    const done = await sendControl(client, target, controller, "restart", "hub", { signal: AbortSignal.timeout(10_000) });
    const doneAt = Date.now();
    expect(done).toEqual({ type: "ControlDone", action: "restart:hub" });
    expect(calls).toEqual([]); // the restart has not run yet when the answer is in hand
    await expect.poll(() => calls, { timeout: 3_000 }).toEqual(["restart:hub"]);
    expect(events[0]!.at).toBeGreaterThanOrEqual(doneAt);
    const rows = readFileSync(join(dir, "audit", "hostd.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ caller: publicKeyToDID(controller.publicKey), command: "restart", service: "hub", result: "ok", reason: null });
  });

  it("refuses an unknown service and a DID that is not on controlAllow; nothing runs", async () => {
    calls.length = 0;
    const target = { did: hostd.did, addrs: [hostAddr] };
    await expect(sendControl(client, target, controller, "restart", "database", { signal: AbortSignal.timeout(10_000) })).rejects.toBeInstanceOf(ControlError);
    const other = await createNode(network({ seednodeEndpoints: [] }), { identity: stranger });
    await startNode(other, createEventBus());
    try {
      await expect(sendControl(other, target, stranger, "restart", "hub", { signal: AbortSignal.timeout(10_000) })).rejects.toBeInstanceOf(ControlError);
    } finally {
      await stopNode(other);
    }
    await new Promise((r) => setTimeout(r, 600));
    expect(calls).toEqual([]);
  });

  it("answers a signed status of its own, with role hostd", async () => {
    const r = await fetchStatus(client, { did: hostd.did, addrs: [hostAddr] }, { signal: AbortSignal.timeout(10_000) });
    expect(r).toMatchObject({ role: "hostd", did: hostd.did, mode: "online" });
  });
});

describe("hostd config", () => {
  it("the example config the owner copies is valid", () => {
    const text = readFileSync(join(__dirname, "../../seednode/deploy/windows/hostd.example.json"), "utf8").replaceAll("<CONTROLLER_DID>", publicKeyToDID(controller.publicKey));
    const raw = JSON.parse(text);
    expect(HostdConfigSchema.safeParse(raw).error?.issues ?? []).toEqual([]);
  });
  it("is strict: unknown keys, a bad service unit and a missing Seednode are refused", () => {
    const base = { network: network({ seednodeEndpoints: ["/dns4/s.example/tcp/443/tls/ws/p2p/12D3KooWabc"] }), services: { hub: "sapps-hub" }, auditFile: "a", keyFile: "k" };
    expect(HostdConfigSchema.safeParse(base).success).toBe(true);
    expect(HostdConfigSchema.safeParse({ ...base, surprise: 1 }).success).toBe(false);
    expect(HostdConfigSchema.safeParse({ ...base, services: { hub: "a b" } }).success).toBe(false);
    expect(HostdConfigSchema.safeParse({ ...base, services: {} }).success).toBe(false);
    expect(HostdConfigSchema.safeParse({ ...base, network: network() }).success).toBe(false);
  });
});
