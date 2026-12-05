// A Hub buys its first seat block from a real Seednode over libp2p, then activates (onboarding, end to end).
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { bootstrapOwner, createHub, getHubStatus, getOnboardingState } from "@sapps/hub-tenancy";
import { generateKeyPair, keyPairSigner, publicKeyToDID, type P2PCoreConfig } from "@sapps/p2p-core";
import { startSeednode, type Seednode } from "@sapps/seednode";
import { startHub, startUiServer, InvalidHubConfig, type Hub, type UiServer } from "../src/index.js";

const PASS = "correct horse battery staple";
const TENANCY_ID = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const USER = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const TOKEN = "test-token-0123456789abcdefghijklmnopqrstuv";

const cleanup: string[] = [];
const hubs: Hub[] = [];
const seeds: Seednode[] = [];
const servers: UiServer[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
  while (hubs.length) await hubs.pop()!.stop();
  while (seeds.length) await seeds.pop()!.stop();
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sapps-hubseed-"));
  cleanup.push(d);
  return d;
};
const network = (): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 400, reconnectIntervalMs: 200,
  dhtQueryTimeoutMs: 500, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});

async function seednode() {
  const d = tmp();
  const seed = await startSeednode({ seednodeId: "seed-1", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: PASS, createKeyIfMissing: true, network: network() });
  seeds.push(seed);
  return seed;
}

async function draftHub(contact: { did: string; addrs: string[] }) {
  const d = tmp();
  const hub = await startHub({
    hubId: "farm", vertical: "Farm", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: PASS, createKeyIfMissing: true,
    network: network(), seednode: contact,
  });
  hubs.push(hub);
  createHub(hub.tenancyDb, { name: "Green Farm", vertical: "Farm" }, { issueDid: () => ({ did: hub.did }), newId: () => TENANCY_ID });
  bootstrapOwner(hub.tenancyDb, TENANCY_ID, { did: USER, name: "Owner" });
  const ui = await startUiServer(hub, { hubId: TENANCY_ID, userDid: USER, token: TOKEN });
  servers.push(ui);
  return { hub, ui };
}

const post = (ui: UiServer, path: string): Promise<{ status: number; body: unknown }> =>
  new Promise((ok, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port: ui.port, path, method: "POST", headers: { host: `127.0.0.1:${ui.port}`, authorization: `Bearer ${TOKEN}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", fail);
    req.end();
  });

describe("Hub and Seednode", () => {
  it("onboarding end to end: the Seednode ACKs one block, seats unlock, the Hub activates", async () => {
    const seed = await seednode();
    const { hub, ui } = await draftHub({ did: seed.did, addrs: seed.addrs });
    expect(hub.seatAck).not.toBeNull();

    expect(await post(ui, "/api/onboarding/seat-block")).toEqual({ status: 200, body: { seatBlocksPurchased: 1 } });
    expect(seed.seatBlocksFor(hub.did)).toBe(1);
    expect(await post(ui, "/api/onboarding/activate")).toEqual({ status: 200, body: { status: "active" } });
    expect(getHubStatus(hub.tenancyDb, TENANCY_ID)).toBe("active");
  });

  it("a Hub pointed at the wrong Seednode DID gets no seats", async () => {
    const seed = await seednode();
    const stranger = publicKeyToDID(keyPairSigner(generateKeyPair()).publicKey);
    const { hub, ui } = await draftHub({ did: stranger, addrs: seed.addrs });
    expect(await post(ui, "/api/onboarding/seat-block")).toEqual({ status: 502, body: { code: "ACK_REJECTED" } });
    expect(getOnboardingState(hub.tenancyDb, TENANCY_ID)).toMatchObject({ seatBlocksPurchased: 0, purchasePending: false });
    expect(seed.seatBlocksFor(hub.did)).toBe(0);
  });

  it("`seednode` needs `network` and a valid contact", async () => {
    const d = tmp();
    const base = { hubId: "farm", vertical: "Farm" as const, dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: PASS, createKeyIfMissing: true };
    const contact = { did: "did:key:z6MkHubOne", addrs: ["/ip4/127.0.0.1/tcp/1"] };
    await expect(startHub({ ...base, transport: async () => {}, seednode: contact })).rejects.toThrow(InvalidHubConfig);
    await expect(startHub({ ...base, network: network(), seednode: { did: "did:web:x", addrs: contact.addrs } })).rejects.toThrow(/did:key/);
    await expect(startHub({ ...base, network: network(), seednode: { did: contact.did, addrs: [] } })).rejects.toThrow(/address/);
  });
});
