// `join`: a valid code is added to the Hub config; a bad code or bad config changes nothing.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeJoinCode, generateKeyPair, keyPairSigner, publicKeyToDID } from "@sapps/p2p-core";
import { joinHubConfig, parseJoinArgs } from "../src/join.js";
import { InvalidRunConfig, loadRunConfig } from "../src/run.js";

const TENANCY_ID = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const USER = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const NETWORK = {
  listenAddrs: [], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "client",
  natTimeouts: { stunMs: 3000, turnMs: 5000, seednodeMs: 10000 }, bootstrapTimeoutMs: 5000, reconnectIntervalMs: 30000,
  dhtQueryTimeoutMs: 10000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5000, maxDelayMs: 3600000, maxAttempts: 48 },
};
const did = publicKeyToDID(keyPairSigner(generateKeyPair()).publicKey);
const code = encodeJoinCode({ host: "seed.example.com", did });

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
function config(over: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "sapps-join-"));
  dirs.push(dir);
  const path = join(dir, "hub.config.json");
  writeFileSync(path, JSON.stringify({
    hubId: "mill", tenancyHubId: TENANCY_ID, name: "Mill", vertical: "Manufacturer",
    dataDir: "./data", keystoreDir: "./keys", userDid: USER, createKeyIfMissing: true, network: NETWORK, ...over,
  }));
  return path;
}
const refused = (fn: () => unknown) => { try { fn(); return null; } catch (e) { return e instanceof InvalidRunConfig ? e.message : "other"; } };

describe("joinHubConfig", () => {
  it("adds the Seednode and sets the seat Seednode, and the result loads as a Hub config", () => {
    const path = config();
    const r = joinHubConfig(path, code);
    expect(r).toMatchObject({ added: true, host: "seed.example.com", did, seatSeednodeSet: true });
    const loaded = loadRunConfig(path);
    expect(loaded.network?.seednodeEndpoints).toHaveLength(1);
    expect(loaded.network?.seednodeEndpoints[0]).toMatch(/^\/dns4\/seed\.example\.com\/tcp\/443\/tls\/ws\/p2p\/12D3KooW/);
    expect(loaded.seednode).toEqual({ did, addrs: loaded.network?.seednodeEndpoints });
  });

  it("is safe to run twice: the second run changes nothing", () => {
    const path = config();
    joinHubConfig(path, code);
    const before = readFileSync(path, "utf8");
    expect(joinHubConfig(path, code)).toMatchObject({ added: false, seatSeednodeSet: false });
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("keeps an existing seat Seednode when a second Seednode is added", () => {
    const path = config();
    joinHubConfig(path, code);
    const other = encodeJoinCode({ host: "two.example.com", did: publicKeyToDID(keyPairSigner(generateKeyPair()).publicKey) });
    expect(joinHubConfig(path, other)).toMatchObject({ added: true, seatSeednodeSet: false });
    const loaded = loadRunConfig(path);
    expect(loaded.network?.seednodeEndpoints).toHaveLength(2);
    expect(loaded.seednode?.did).toBe(did);
  });

  it("changes nothing for a bad code, a Hub with no network section, or an unreadable file", () => {
    const path = config();
    const before = readFileSync(path, "utf8");
    expect(refused(() => joinHubConfig(path, code.replace("seed.example", "sead.example")))).toContain("typo");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(refused(() => joinHubConfig(config({ network: undefined }), code))).toContain("no network section");
    expect(refused(() => joinHubConfig(join(tmpdir(), "does-not-exist.json"), code))).toContain("cannot read JSON");
  });
});

describe("parseJoinArgs", () => {
  it("needs both flags", () => {
    expect(parseJoinArgs(["--", "--config", "a.json", "--code", "x"])).toEqual({ configPath: "a.json", code: "x" });
    expect(refused(() => parseJoinArgs(["--config", "a.json"]))).toContain("usage");
  });
});
