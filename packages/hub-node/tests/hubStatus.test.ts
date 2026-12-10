// A Hub serves the signed health report (/sapps/status/1.0.0) to the DIDs in `statusAllow`, and to nobody else.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEventBus, createNode, fetchStatus, generateKeyPair, keyPairSigner, publicKeyToDID, startNode, stopNode, StatusError,
  type HubNode, type P2PCoreConfig, type Signer,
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
  return { did: publicKeyToDID(signer.publicKey), node };
}

async function hub(statusAllow?: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "sapps-hubstatus-"));
  cleanup.push(dir);
  const h = await startHub({
    hubId: "farm", vertical: "Farm", dataDir: join(dir, "data"), keystoreDir: join(dir, "keys"), passphrase: PASS, createKeyIfMissing: true,
    network: network(), ...(statusAllow ? { statusAllow } : {}),
  });
  hubs.push(h);
  return { h, target: { did: h.did, addrs: h.node!.getMultiaddrs().map((a) => a.toString()) } };
}
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof StatusError ? e.code : `other:${String(e)}`));

describe("Hub status report", () => {
  it("answers an allowed DID with a signed report: role hub, its mode, its queue, its DID and version", async () => {
    const asker = await bot();
    const { h, target } = await hub([asker.did]);
    const r = await fetchStatus(asker.node, target);
    expect(r).toMatchObject({ did: h.did, role: "hub", mode: h.networkStatus(), queue: h.outboundPending() });
    expect(r.mode).toBe("island");
    expect(r.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("gives a stranger the fixed refusal", async () => {
    const asker = await bot();
    const stranger = await bot();
    const { target } = await hub([asker.did]);
    expect(await code(fetchStatus(stranger.node, target))).toBe("refused");
  });

  it("gives nobody a report when statusAllow is empty or missing", async () => {
    const asker = await bot();
    const a = await hub([]);
    const b = await hub();
    expect(await code(fetchStatus(asker.node, a.target))).toBe("refused");
    expect(await code(fetchStatus(asker.node, b.target))).toBe("refused");
  });

  it("stops serving when the Hub stops", async () => {
    const asker = await bot();
    const { h, target } = await hub([asker.did]);
    await h.stop();
    expect(await code(fetchStatus(asker.node, target, { signal: AbortSignal.timeout(1_500) }))).toBe("unreachable");
  });

  it("refuses a statusAllow entry that is not a did:key, and any entry without a network", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sapps-hubstatus-"));
    cleanup.push(dir);
    const base = { hubId: "farm", vertical: "Farm" as const, dataDir: join(dir, "data"), keystoreDir: join(dir, "keys"), passphrase: PASS, createKeyIfMissing: true };
    await expect(startHub({ ...base, network: network(), statusAllow: ["did:web:example.com"] })).rejects.toBeInstanceOf(InvalidHubConfig);
    await expect(startHub({ ...base, network: network(), statusAllow: ["did:key:zNotARealKey"] })).rejects.toBeInstanceOf(InvalidHubConfig);
    const good = (await bot()).did;
    await expect(startHub({ ...base, transport: async () => { throw new Error("x"); }, statusAllow: [good] })).rejects.toBeInstanceOf(InvalidHubConfig);
  });
});
