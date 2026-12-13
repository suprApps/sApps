// A Hub takes signed start/stop/restart (/sapps/control/1.0.0) only from the DIDs in `controlAllow`, and writes one audit line per request.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEventBus, createNode, ControlError, sendControl, generateKeyPair, keyPairSigner, publicKeyToDID, startNode, stopNode,
  type HubNode, type LifecycleExecutor, type P2PCoreConfig, type Signer,
} from "@sapps/p2p-core";
import { startHub, InvalidHubConfig, type Hub } from "../src/index.js";

const PASS = "correct horse battery staple";
const cleanup: string[] = [];
const hubs: Hub[] = [];
const nodes: HubNode[] = [];

afterEach(async () => {
  while (hubs.length) await hubs.pop()!.stop();
  while (nodes.length) await stopNode(nodes.pop()!);
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

const network = (): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 400, reconnectIntervalMs: 200,
  dhtQueryTimeoutMs: 500, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});

async function bot() {
  const signer: Signer = keyPairSigner(generateKeyPair());
  const node = await createNode(network(), { identity: signer });
  nodes.push(node);
  await startNode(node, createEventBus());
  return { did: publicKeyToDID(signer.publicKey), node, signer };
}

const calls: string[] = [];
const executor: LifecycleExecutor = {
  start: async (s) => { calls.push(`start:${s}`); },
  stop: async (s) => { calls.push(`stop:${s}`); },
  restart: async (s) => { calls.push(`restart:${s}`); },
};

async function hub(controlAllow?: string[]) {
  calls.length = 0;
  const dir = mkdtempSync(join(tmpdir(), "sapps-hubctl-"));
  cleanup.push(dir);
  const h = await startHub({
    hubId: "farm", vertical: "Farm", dataDir: join(dir, "data"), keystoreDir: join(dir, "keys"), passphrase: PASS, createKeyIfMissing: true,
    network: network(), lifecycle: { services: ["hub"], executor }, ...(controlAllow ? { controlAllow } : {}),
  });
  hubs.push(h);
  return { h, auditFile: join(dir, "data", "control-audit.jsonl"), target: { did: h.did, addrs: h.node!.getMultiaddrs().map((a) => a.toString()) } };
}
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof ControlError ? e.code : `other:${String(e)}`));

describe("Hub signed lifecycle control", () => {
  it("runs a command from an allowed DID and refuses a stranger, one audit line each", async () => {
    const ctl = await bot();
    const stranger = await bot();
    const { target, auditFile } = await hub([ctl.did]);
    expect(await code(sendControl(ctl.node, target, ctl.signer, "restart", "hub"))).toBe("ok");
    expect(await code(sendControl(stranger.node, target, stranger.signer, "restart", "hub"))).toBe("refused");
    expect(calls).toEqual(["restart:hub"]);
    const rows = readFileSync(auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rows.map((r) => [r.caller, r.result, r.reason])).toEqual([[ctl.did, "ok", null], [stranger.did, "refused", "not_allowed"]]);
  });

  it("gives nobody control when controlAllow is empty or missing", async () => {
    const ctl = await bot();
    const a = await hub([]);
    expect(await code(sendControl(ctl.node, a.target, ctl.signer, "stop", "hub"))).toBe("refused");
    const b = await hub();
    expect(await code(sendControl(ctl.node, b.target, ctl.signer, "stop", "hub"))).toBe("refused");
    expect(calls).toEqual([]);
  });

  it("refuses a bad controlAllow entry, and a list with no network or no lifecycle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sapps-hubctl-"));
    cleanup.push(dir);
    const base = { hubId: "farm", vertical: "Farm" as const, dataDir: join(dir, "data"), keystoreDir: join(dir, "keys"), passphrase: PASS, createKeyIfMissing: true };
    const good = (await bot()).did;
    await expect(startHub({ ...base, network: network(), lifecycle: { services: ["hub"], executor }, controlAllow: ["did:web:example.com"] })).rejects.toBeInstanceOf(InvalidHubConfig);
    await expect(startHub({ ...base, transport: async () => { throw new Error("x"); }, controlAllow: [good] })).rejects.toBeInstanceOf(InvalidHubConfig);
    await expect(startHub({ ...base, network: network(), controlAllow: [good] })).rejects.toBeInstanceOf(InvalidHubConfig);
  });
});
