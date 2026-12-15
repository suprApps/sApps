// A Seednode publishes its signed address record to another Seednode, and a Hub finds it from the connection code alone.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEventBus, createNode, decodeConnectionCode, lookupAddrRecord, startNode, stopNode, type HubNode, type P2PCoreConfig,
} from "@sapps/p2p-core";
import { startSeednode, type Seednode } from "../src/seednode.js";
import { SeednodeRunConfigSchema } from "../src/run.js";
import { DEFAULT_DIRECTORY_PEERS } from "@sapps/p2p-core";

const network = (): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0/ws"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});
const dirs: string[] = [];
const seeds: Seednode[] = [];
const nodes: HubNode[] = [];
afterEach(async () => {
  while (seeds.length) await seeds.pop()!.stop();
  while (nodes.length) await stopNode(nodes.pop()!);
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const seed = async (id: string, directoryPeers: string[] = []): Promise<Seednode> => {
  const d = mkdtempSync(join(tmpdir(), "sapps-dir-"));
  dirs.push(d);
  const s = await startSeednode({
    seednodeId: id, dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: "correct horse battery staple", createKeyIfMissing: true,
    network: network(), directoryPeers, allowLocalAddrs: true, limits: { inboundConnectionThreshold: 1_000 },
  });
  seeds.push(s);
  return s;
};
const until = async (fn: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe("Seednode directory", () => {
  it("publishes its record to a directory Seednode; a Hub with only the code finds it; the code is fixed by the key", async () => {
    const dir = await seed("dir");
    const s = await seed("seed", [dir.addrs[0]!]);
    await until(() => dir.directory.get(s.did) !== null);

    const hub = await createNode(network());
    await startNode(hub, createEventBus());
    nodes.push(hub);
    const record = await lookupAddrRecord(hub, decodeConnectionCode(s.connectionCode), [dir.addrs[0]!], { allowLocalAddrs: true });
    expect(record).toMatchObject({ did: s.did, addrs: s.addrs });
    expect(s.connectionCode).toMatch(/^SEED(-[0-9A-Z]{4}){14}$/);
    // The Seednode also serves its own record.
    expect(s.directory.get(s.did)?.seq).toBe(record.seq);
  });

  it("the config file defaults to the owner's Seednode as the one directory peer; [] or another list overrides it", () => {
    const base = { seednodeId: "s", dataDir: "d", keystoreDir: "k", network: network() };
    const parsed = SeednodeRunConfigSchema.parse(base);
    expect(parsed.directoryPeers).toEqual(["/dns4/seed.daup.co.za/tcp/443/tls/ws/p2p/12D3KooWEwdwL4ZB6cuiFtDskE2eko5GEUQXCAENeZ5DF1DgHbR5"]);
    expect(parsed.directoryPeers).toEqual([...DEFAULT_DIRECTORY_PEERS]);
    expect(DEFAULT_DIRECTORY_PEERS[0]!.split("/p2p/")[1]).toMatch(/^12D3KooW[1-9A-HJ-NP-Za-km-z]{44}$/); // an Ed25519 peer id
    expect(SeednodeRunConfigSchema.parse({ ...base, directoryPeers: [] }).directoryPeers).toEqual([]);
    const mine = "/dns4/dir.example.com/tcp/443/tls/ws/p2p/12D3KooWD3eckifWpRn9wQpMG9R9hX3sD158z7EqHWmweQAtuh4Z";
    expect(SeednodeRunConfigSchema.parse({ ...base, directoryPeers: [mine] }).directoryPeers).toEqual([mine]);
  });
});
