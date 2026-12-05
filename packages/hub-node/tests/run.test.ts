// The start command: config loading, first start (draft record), restart, and stop.
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { getHubPublicProfile, createHub } from "@sapps/hub-tenancy";
import { loadRunConfig, parseArgs, runHub, InvalidRunConfig, type RunningHub, type HubRunConfig } from "../src/run.js";
import { startHub } from "../src/startHub.js";

const PASS = "correct horse battery staple";
const TENANCY_ID = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const USER = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";

const cleanup: string[] = [];
const running: RunningHub[] = [];
afterEach(async () => {
  while (running.length) await running.pop()!.stop();
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sapps-run-"));
  cleanup.push(d);
  return d;
};
function writeConfig(dir: string, over: Record<string, unknown> = {}) {
  const ui = join(dir, "ui");
  mkdirSync(ui, { recursive: true });
  writeFileSync(join(ui, "index.html"), "<!doctype html><title>shell</title>");
  const path = join(dir, "hub.config.json");
  writeFileSync(path, JSON.stringify({
    hubId: "mill", tenancyHubId: TENANCY_ID, name: "Mill", vertical: "Manufacturer",
    dataDir: "./data", keystoreDir: "./keys", userDid: USER, createKeyIfMissing: true, ui: { dir: "./ui" }, ...over,
  }));
  return path;
}
function get(url: string, path: string, token: string): Promise<{ status: number; body: string }> {
  const u = new URL(url);
  return new Promise((ok, fail) => {
    const req = httpRequest({ host: u.hostname, port: u.port, path, headers: { authorization: `Bearer ${token}` } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => ok({ status: res.statusCode!, body }));
    });
    req.on("error", fail);
    req.end();
  });
}
const tokenOf = (url: string) => new URL(url).hash.slice("#token=".length);

describe("parseArgs", () => {
  it("reads --config, with or without a -- separator", () => {
    expect(parseArgs(["--config", "a.json"])).toEqual({ configPath: "a.json" });
    expect(parseArgs(["--", "--config", "a.json"])).toEqual({ configPath: "a.json" });
    expect(() => parseArgs([])).toThrow(InvalidRunConfig);
    expect(() => parseArgs(["--config"])).toThrow(/usage/);
    expect(() => parseArgs(["--config", "--other"])).toThrow(/usage/);
  });
});

describe("loadRunConfig", () => {
  it("resolves paths against the config file and fills defaults", () => {
    const dir = tmp();
    const c = loadRunConfig(writeConfig(dir));
    expect(c.dataDir).toBe(join(dir, "data"));
    expect(c.keystoreDir).toBe(join(dir, "keys"));
    expect(c.ui).toEqual({ dir: join(dir, "ui"), port: 0 });
    expect(c.announce).toBe(false);
  });

  it("refuses bad files: not JSON, unknown keys, a passphrase field, bad values, announce without network", () => {
    const dir = tmp();
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{nope");
    expect(() => loadRunConfig(bad)).toThrow(/cannot read JSON/);
    expect(() => loadRunConfig(join(dir, "missing.json"))).toThrow(/cannot read JSON/);
    expect(() => loadRunConfig(writeConfig(dir, { passphrase: "x" }))).toThrow(InvalidRunConfig);
    expect(() => loadRunConfig(writeConfig(dir, { vertical: "Bakery" }))).toThrow(/vertical/);
    expect(() => loadRunConfig(writeConfig(dir, { tenancyHubId: "not-a-uuid" }))).toThrow(/tenancyHubId/);
    expect(() => loadRunConfig(writeConfig(dir, { announce: true }))).toThrow(/announce needs network/);
    const seednode = { did: "did:key:z6MkHubOne", addrs: ["/ip4/127.0.0.1/tcp/4100/p2p/12D3KooWx"] };
    expect(() => loadRunConfig(writeConfig(dir, { seednode }))).toThrow(/seednode needs network/);
    expect(() => loadRunConfig(writeConfig(dir, { seednode: { ...seednode, addrs: [] } }))).toThrow(/seednode/);
    expect(() => loadRunConfig(writeConfig(dir, { seednode: { ...seednode, did: "did:web:x" } }))).toThrow(/seednode/);
    // The guest door is off unless asked for, and needs a host and a real port.
    expect(loadRunConfig(writeConfig(dir)).public).toBeUndefined();
    expect(loadRunConfig(writeConfig(dir, { public: { host: "0.0.0.0", port: 8080 } })).public).toEqual({ host: "0.0.0.0", port: 8080 });
    expect(() => loadRunConfig(writeConfig(dir, { public: { host: "0.0.0.0", port: 0 } }))).toThrow(/public/);
    expect(() => loadRunConfig(writeConfig(dir, { public: { port: 8080 } }))).toThrow(/public/);
  });
});

describe("runHub", () => {
  it("needs SAPPS_KS_PASS", async () => {
    const config = loadRunConfig(writeConfig(tmp()));
    await expect(runHub(config, {})).rejects.toThrow(/SAPPS_KS_PASS/);
  });

  it("first start: makes the key and a draft Hub record, serves the UI and /api/hub", async () => {
    const config = loadRunConfig(writeConfig(tmp()));
    const r = await runHub(config, { SAPPS_KS_PASS: PASS });
    running.push(r);
    expect(r.ui.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=/);
    expect(getHubPublicProfile(r.hub.tenancyDb, TENANCY_ID)).toMatchObject({ did: r.hub.did, name: "Mill", vertical: "Manufacturer", status: "draft" });
    const hub = await get(r.ui.url, "/api/hub", tokenOf(r.ui.url));
    expect(JSON.parse(hub.body)).toEqual({ name: "Mill", vertical: "Manufacturer", status: "draft", networkMode: "island" });
    expect((await get(r.ui.url, "/hub", "")).body).toContain("<title>shell</title>");
    expect(r.hub.agent).not.toBeNull();
    // The UI user is now the owner, so the agent chat accepts them.
    expect(r.ownerCreated).toBe(true);
    expect(r.userActive).toBe(true);
    expect(r.hub.tenancyDb.$client.prepare("SELECT did, role, bootstrap FROM hub_users").all()).toEqual([{ did: USER, role: "owner", bootstrap: 1 }]);
  });

  it("owner setup happens once: a restart, or another DID later, makes no new owner", async () => {
    const dir = tmp();
    const config = loadRunConfig(writeConfig(dir));
    await (await runHub(config, { SAPPS_KS_PASS: PASS })).stop();
    const again = await runHub(config, { SAPPS_KS_PASS: PASS });
    expect(again.ownerCreated).toBe(false);
    expect(again.userActive).toBe(true);
    await again.stop();
    const stranger = await runHub({ ...config, userDid: "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH" }, { SAPPS_KS_PASS: PASS });
    running.push(stranger);
    expect(stranger.ownerCreated).toBe(false);
    expect(stranger.userActive).toBe(false);
    expect(stranger.hub.tenancyDb.$client.prepare("SELECT did FROM hub_users").all()).toEqual([{ did: USER }]);
  });

  it("restart: same key and record, a new token each time; stop is safe twice", async () => {
    const config = loadRunConfig(writeConfig(tmp()));
    const first = await runHub(config, { SAPPS_KS_PASS: PASS });
    const did = first.hub.did;
    const firstToken = tokenOf(first.ui.url);
    await first.stop();
    await first.stop();

    const second = await runHub({ ...config, createKeyIfMissing: false }, { SAPPS_KS_PASS: PASS });
    running.push(second);
    expect(second.hub.did).toBe(did);
    expect(tokenOf(second.ui.url)).not.toBe(firstToken);
    expect((await get(second.ui.url, "/api/hub", firstToken)).status).toBe(401);
  });

  it("without a network: no node, the Hub reports island mode, and the agent has no online-only tools", async () => {
    const config = loadRunConfig(writeConfig(tmp()));
    const r = await runHub(config, { SAPPS_KS_PASS: PASS });
    running.push(r);
    expect(r.hub.node).toBeNull();
    expect(r.hub.networkStatus()).toBe("island");
    expect(r.hub.agent!.session().tools.map((t) => t["name"])).not.toContain("dispatch_purchase_order");
  });

  it("a wrong passphrase stops it before anything starts", async () => {
    const dir = tmp();
    const config = loadRunConfig(writeConfig(dir));
    await (await runHub(config, { SAPPS_KS_PASS: PASS })).stop();
    await expect(runHub(config, { SAPPS_KS_PASS: "the wrong passphrase" })).rejects.toThrow();
  });

  it("a tenancy record for another key is refused, and the Hub is stopped again", async () => {
    const dir = tmp();
    const config = loadRunConfig(writeConfig(dir));
    // A record with this id already exists, made by a different key.
    const other = await startHub({ hubId: "other", vertical: "Manufacturer", dataDir: config.dataDir, keystoreDir: join(dir, "other-keys"), passphrase: PASS, createKeyIfMissing: true, transport: async () => {} });
    createHub(other.tenancyDb, { name: "Not mine", vertical: "Manufacturer" }, { issueDid: () => ({ did: other.did }), newId: () => TENANCY_ID });
    await other.stop();
    await expect(runHub(config as HubRunConfig, { SAPPS_KS_PASS: PASS })).rejects.toThrow(/does not match/);
    // Nothing was left open: the same data dir can be opened again.
    const again = await startHub({ hubId: "other", vertical: "Manufacturer", dataDir: config.dataDir, keystoreDir: join(dir, "other-keys"), passphrase: PASS, transport: async () => {} });
    await again.stop();
  });
});
