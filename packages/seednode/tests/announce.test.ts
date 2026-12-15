// A Seednode behind a tunnel (Cloudflare Tunnel): it listens on plain local ws and announces its public wss name.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { P2PCoreConfig } from "@sapps/p2p-core";
import { SeednodeAnnounceError, startSeednode, type Seednode } from "../src/seednode.js";
import { loadSeednodeConfig } from "../src/run.js";

const network = (): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0/ws"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});

const dirs: string[] = [];
const seeds: Seednode[] = [];
afterEach(async () => {
  while (seeds.length) await seeds.pop()!.stop();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sapps-announce-"));
  dirs.push(d);
  return d;
};
const base = (d: string) => ({ seednodeId: "seed-1", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: "correct horse battery staple", createKeyIfMissing: true, network: network() });

describe("announceAddrs", () => {
  it("lists the public wss address with the peer id, not the local listen address", async () => {
    const seed = await startSeednode({ ...base(tmp()), announceAddrs: ["/dns4/seed.daup.co.za/tcp/443/tls/ws"] });
    seeds.push(seed);
    expect(seed.addrs).toEqual([`/dns4/seed.daup.co.za/tcp/443/tls/ws/p2p/${seed.node.peerId.toString()}`]);
    // The listener is still the local plain ws one.
    expect(seed.node.getMultiaddrs().some((a) => a.toString().includes("/ip4/127.0.0.1/tcp/") && a.toString().endsWith(`/ws/p2p/${seed.node.peerId.toString()}`))).toBe(true);
  });

  it("the health page marks an own address (no tunnel of ours), so it shows green and says so", async () => {
    const d = tmp();
    const seed = await startSeednode({ ...base(d), announceAddrs: ["/dns4/seed.daup.co.za/tcp/443/tls/ws"], health: { port: 0, statusFile: join(d, "status", "health.json") } });
    seeds.push(seed);
    const r = await fetch(`http://127.0.0.1:${seed.healthPort}/health`);
    const body = (await r.json()) as { ownAddress: boolean; tunnel: unknown; overall: string };
    expect(body).toMatchObject({ ownAddress: true, tunnel: null, overall: "ok" });
  });

  it("without announceAddrs the listen addresses are reported as before", async () => {
    const seed = await startSeednode(base(tmp()));
    seeds.push(seed);
    expect(seed.addrs.every((a) => a.startsWith("/ip4/127.0.0.1/tcp/"))).toBe(true);
  });

  it.each([
    "/ip4/203.0.113.5/tcp/443/tls/ws",
    "/dns4/seed.daup.co.za/tcp/443/ws",
    "/dns4/seed.daup.co.za/tcp/443/tls/ws/p2p/12D3KooWabc",
    "/dns4/bad_host!/tcp/443/tls/ws",
    "/dns4/seed.daup.co.za/tcp/0/tls/ws",
    "/dns4/seed.daup.co.za/tcp/70000/tls/ws",
  ])("refuses %s before anything starts", async (addr) => {
    await expect(startSeednode({ ...base(tmp()), announceAddrs: [addr] })).rejects.toBeInstanceOf(SeednodeAnnounceError);
  });

  it("is read from the config file", () => {
    const d = tmp();
    const file = join(d, "seednode.json");
    writeFileSync(file, JSON.stringify({ seednodeId: "s", dataDir: "./data", keystoreDir: "./keys", network: network(), announceAddrs: ["/dns4/seed.daup.co.za/tcp/443/tls/ws"] }));
    expect(loadSeednodeConfig(file).announceAddrs).toEqual(["/dns4/seed.daup.co.za/tcp/443/tls/ws"]);
  });
});
