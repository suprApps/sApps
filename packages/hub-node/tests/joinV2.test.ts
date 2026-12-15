// `join --code SEED-...`: the Hub looks the Seednode up in a directory, checks the signed record, and keeps the key.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEventBus, createNode, DEFAULT_DIRECTORY_PEERS, encodeConnectionCode, generateKeyPair, keyPairSigner, publicKeyToDID, publishAddrRecord, registerAddrDirectory, signAddrRecord,
  startNode, stopNode, type AddrRecord, type HubNode, type P2PCoreConfig, type Signer,
} from "@sapps/p2p-core";
import { joinHubConfigV2, refreshJoinedSeednodes } from "../src/join.js";
import { InvalidRunConfig, loadRunConfig } from "../src/run.js";

const TENANCY_ID = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const USER = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const NETWORK: P2PCoreConfig = {
  listenAddrs: [], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "client",
  natTimeouts: { stunMs: 3000, turnMs: 5000, seednodeMs: 10000 }, bootstrapTimeoutMs: 5000, reconnectIntervalMs: 30000,
  dhtQueryTimeoutMs: 10000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5000, maxDelayMs: 3600000, maxAttempts: 48 },
};
const LOCAL = { allowLocalAddrs: true } as const;
const nodes: HubNode[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(nodes.splice(0).map((n) => stopNode(n).catch(() => {})));
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const start = async (identity?: Signer): Promise<HubNode> => {
  const n = await createNode({ ...NETWORK, listenAddrs: ["/ip4/127.0.0.1/tcp/0/ws"] }, { limits: { inboundConnectionThreshold: 1_000 }, ...(identity ? { identity } : {}) });
  await startNode(n, createEventBus());
  nodes.push(n);
  return n;
};
const wsAddr = (n: HubNode): string => n.getMultiaddrs().map((a) => a.toString()).find((a) => a.includes("/ws/p2p/"))!;
function config(directoryPeers: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "sapps-joinv2-"));
  dirs.push(dir);
  const path = join(dir, "hub.config.json");
  writeFileSync(path, JSON.stringify({
    hubId: "mill", tenancyHubId: TENANCY_ID, name: "Mill", vertical: "Manufacturer", dataDir: "./data", keystoreDir: "./keys",
    userDid: USER, createKeyIfMissing: true, network: NETWORK, directoryPeers,
  }));
  return path;
}
async function world() {
  const dirNode = await start();
  await registerAddrDirectory(dirNode, LOCAL);
  const signer = keyPairSigner(generateKeyPair());
  const seed = await start(signer);
  const did = publicKeyToDID(signer.publicKey);
  const publish = async (n: HubNode, seq: number, over: Partial<{ issuedAt: Date; ttlMs: number }> = {}) =>
    publishAddrRecord(seed, [wsAddr(dirNode)], signAddrRecord(signer, { addrs: [wsAddr(n)], seq, issuedAt: new Date(), ...over }), LOCAL);
  return { dirAddr: wsAddr(dirNode), signer, seed, did, code: encodeConnectionCode(did), publish };
}
const refusedMessage = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return e instanceof InvalidRunConfig ? e.message : "other"; } };

describe("join with a v2 connection code", () => {
  it("looks the Seednode up from the code alone, writes its key and address, and the result loads", async () => {
    const w = await world();
    await w.publish(w.seed, 1);
    const path = config([w.dirAddr]);
    expect(await joinHubConfigV2(path, w.code, LOCAL)).toMatchObject({ added: true, did: w.did, seatSeednodeSet: true });
    const loaded = loadRunConfig(path);
    expect(loaded.joinedSeednodes).toEqual([w.did]);
    expect(loaded.network?.seednodeEndpoints).toEqual([wsAddr(w.seed)]);
    expect(loaded.seednode?.did).toBe(w.did);
    expect(await joinHubConfigV2(path, w.code, LOCAL)).toMatchObject({ added: false, seatSeednodeSet: false });
    expect(loadRunConfig(path).network?.seednodeEndpoints).toHaveLength(1);
  });

  it("changes nothing when the code has a typo, nothing answers, nothing is stored, or the record is forged or expired", async () => {
    const w = await world();
    const path = config([w.dirAddr]);
    const before = readFileSync(path, "utf8");
    expect(await refusedMessage(joinHubConfigV2(path, w.code.replace(/.$/, w.code.endsWith("0") ? "1" : "0"), LOCAL))).toContain("typo");
    expect(await refusedMessage(joinHubConfigV2(path, w.code, LOCAL))).toContain("no address"); // not published yet
    await w.publish(w.seed, 1, { issuedAt: new Date(Date.now() - 7_200_000), ttlMs: 60_000 }); // expired: the directory itself refuses it
    expect(await refusedMessage(joinHubConfigV2(path, w.code, LOCAL))).toContain("no address");
    expect(await refusedMessage(joinHubConfigV2(config(["/ip4/127.0.0.1/tcp/1/ws/p2p/12D3KooWD3eckifWpRn9wQpMG9R9hX3sD158z7EqHWmweQAtuh4Z"]), w.code, LOCAL))).toContain("No directory Seednode answered");
    // A real Hub (no local-address allowance) refuses a record that points at an IP.
    await w.publish(w.seed, 2);
    expect(await refusedMessage(joinHubConfigV2(path, w.code))).toContain("not a public web name");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("refuses a v1 code, a Hub with no network, an unreadable file, and a code nobody has published", async () => {
    const w = await world();
    const path = config([w.dirAddr]);
    expect(await refusedMessage(joinHubConfigV2(path, "sapps-seed:1:x"))).toBeTruthy();
    const noNet = config([]);
    writeFileSync(noNet, JSON.stringify({ ...JSON.parse(readFileSync(noNet, "utf8")), network: undefined }));
    expect(await refusedMessage(joinHubConfigV2(noNet, w.code, LOCAL))).toContain("no network section");
    expect(await refusedMessage(joinHubConfigV2(join(tmpdir(), "nope-joinv2.json"), w.code, LOCAL))).toContain("cannot read JSON");
    const notObject = config([]);
    writeFileSync(notObject, "[]");
    expect(await refusedMessage(joinHubConfigV2(notObject, w.code, LOCAL))).toContain("is not a Hub config");
    // A directory that serves another Seednode's record for this code: refused as a different Seednode.
    const other = keyPairSigner(generateKeyPair());
    const otherCode = encodeConnectionCode(publicKeyToDID(other.publicKey));
    await w.publish(w.seed, 1);
    expect(await refusedMessage(joinHubConfigV2(path, otherCode, LOCAL))).toContain("no address");
  });

  it("names each refusal of a bad directory answer in plain words, and writes nothing", async () => {
    const w = await world();
    let answer: AddrRecord | null = null;
    const liar = await start();
    await registerAddrDirectory(liar, { ...LOCAL, directory: { put: () => "stored", get: () => answer, size: 0 } });
    const path = config([wsAddr(liar)]);
    const before = readFileSync(path, "utf8");
    const good = signAddrRecord(w.signer, { addrs: [wsAddr(w.seed)], seq: 5, issuedAt: new Date() });
    const other = keyPairSigner(generateKeyPair());
    const cases: Array<[AddrRecord, string]> = [
      [{ ...good, seq: 6 }, "forged or damaged"],
      [signAddrRecord(w.signer, { addrs: [wsAddr(w.seed)], seq: 5, issuedAt: new Date(Date.now() - 7_200_000), ttlMs: 60_000 }), "expired"],
      [signAddrRecord(w.signer, { addrs: [wsAddr(w.seed)], seq: 5, issuedAt: new Date(Date.now() + 3_600_000) }), "clock"],
      [signAddrRecord(other, { addrs: ["/ip4/127.0.0.1/tcp/9/ws/p2p/x"], seq: 5, issuedAt: new Date() }), "different Seednode"],
      [{ ...good, peerId: "12D3KooWD3eckifWpRn9wQpMG9R9hX3sD158z7EqHWmweQAtuh4Z" }, "forged or damaged"],
    ];
    for (const [record, words] of cases) {
      answer = record;
      expect(await refusedMessage(joinHubConfigV2(path, w.code, LOCAL)), words).toContain(words);
    }
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("refuses a ninth Seednode, and a join that would leave the config invalid", async () => {
    const w = await world();
    await w.publish(w.seed, 1);
    const full = config([w.dirAddr]);
    const dids = Array.from({ length: 8 }, () => publicKeyToDID(keyPairSigner(generateKeyPair()).publicKey));
    writeFileSync(full, JSON.stringify({ ...JSON.parse(readFileSync(full, "utf8")), joinedSeednodes: dids }));
    expect(await refusedMessage(joinHubConfigV2(full, w.code, LOCAL))).toContain("already uses 8");
    const bad = config([w.dirAddr]);
    writeFileSync(bad, JSON.stringify({ ...JSON.parse(readFileSync(bad, "utf8")), name: "" }));
    expect(await refusedMessage(joinHubConfigV2(bad, w.code, LOCAL))).toContain("would not be valid");
  });

  it("a Hub config with no directoryPeers field gets the owner's Seednode; [] means none", async () => {
    const path = config([]);
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    delete raw.directoryPeers;
    writeFileSync(path, JSON.stringify(raw));
    expect(loadRunConfig(path).directoryPeers).toEqual([...DEFAULT_DIRECTORY_PEERS]);
    expect(DEFAULT_DIRECTORY_PEERS).toEqual(["/dns4/seed.daup.co.za/tcp/443/tls/ws/p2p/12D3KooWEwdwL4ZB6cuiFtDskE2eko5GEUQXCAENeZ5DF1DgHbR5"]);
    expect(loadRunConfig(config([])).directoryPeers).toEqual([]);
    // With [] and no Seednodes, join asks nobody: a plain error at once, no dial to the default.
    const w = await world();
    expect(await refusedMessage(joinHubConfigV2(config([]), w.code, LOCAL))).toContain("No directory Seednode answered");
  });

  it("heals at start: the stored address is replaced by the one in the newest record", async () => {
    const w = await world();
    await w.publish(w.seed, 1);
    const path = config([w.dirAddr]);
    await joinHubConfigV2(path, w.code, LOCAL);
    const moved = await start(w.signer); // same key, new address
    await w.publish(moved, 2);
    const healed = await refreshJoinedSeednodes(loadRunConfig(path), LOCAL);
    expect(healed.network?.seednodeEndpoints).toEqual([wsAddr(moved)]);
    expect(healed.seednode?.addrs).toEqual([wsAddr(moved)]);
    // Directory down: the Hub keeps the stored address and still starts.
    const errors: string[] = [];
    const kept = await refreshJoinedSeednodes({ ...healed, directoryPeers: [], network: { ...healed.network!, seednodeEndpoints: [wsAddr(moved)] }, joinedSeednodes: [w.did] }, { ...LOCAL, onError: (d) => errors.push(d) });
    expect(kept.network?.seednodeEndpoints).toEqual([wsAddr(moved)]);
    expect(errors).toEqual([w.did]);
  });
});
