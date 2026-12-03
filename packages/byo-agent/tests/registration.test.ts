// TASK-BYO-011: agent registration lifecycle.
import { describe, it, expect, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHubDb, runMigrations, agentConfig, agentSecrets } from "@sapps/hub-tenancy/db";
import { createHub, createSecretStore, secretKeyFromSigner } from "@sapps/hub-tenancy";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";
import { createAgentRegistry, type RegistryDeps } from "../src/registration/agentConfig.js";
import { endpointError, isAgentEndpointError } from "../src/routing/errors.js";

const URL_A = "https://agent-a.example.test/v1/chat/completions";
const URL_B = "https://agent-b.example.test/v1/chat/completions";
const KEY_A = "fake-key-alpha-for-tests";
const KEY_B = "fake-key-bravo-for-tests";

function setup(over: Partial<RegistryDeps> = {}) {
  const db = createHubDb(":memory:");
  runMigrations(db);
  const signer = keyPairSigner(generateKeyPair());
  const hub = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid: () => ({ did: publicKeyToDID(signer.publicKey) }) });
  const secrets = createSecretStore(db, secretKeyFromSigner(signer));
  /** Endpoints that answer OK; anything else fails like a real probe would. */
  const good = new Set([`${URL_A}|${KEY_A}`, `${URL_A}|${KEY_B}`, `${URL_B}|${KEY_A}`, `${URL_B}|${KEY_B}`]);
  const probe = vi.fn(async (url: string, key: string) => (good.has(`${url}|${key}`) ? ("ok" as const) : endpointError(401, "the endpoint refused the API key")));
  const purge = vi.fn(() => 3);
  const registry = createAgentRegistry({ db, secrets, probe, activityLog: { purge }, now: () => new Date("2026-12-01T10:00:00.000Z"), ...over });
  return { db, hubId: hub.hubId, registry, probe, purge, good, secrets };
}
type S = ReturnType<typeof setup>;
const dump = (s: S) => JSON.stringify({ c: s.db.select().from(agentConfig).all(), k: s.db.$client.prepare("SELECT ref, hub_id FROM agent_secrets").all() });

describe("register", () => {
  it("failing probe: no key stored, nothing usable, the typed error comes back", async () => {
    const s = setup();
    const r = await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: "wrong-key" });
    expect(isAgentEndpointError(r)).toBe(true);
    expect(r).toMatchObject({ code: "ENDPOINT_ERROR", httpStatus: 401 });
    expect(s.db.select().from(agentSecrets).all()).toEqual([]);
    expect(s.registry.getStatus(s.hubId)).toBe("validation-failed");
    expect(s.registry.getCredentials(s.hubId)).toBeNull();
    expect(dump(s)).not.toContain("wrong-key");
  });

  it("passing probe: registered, the key stored only encrypted, nothing in the row or the result reveals it", async () => {
    const s = setup();
    const r = await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A });
    expect(r).toEqual({ code: "OK", registration: { status: "registered", telemetryEnabled: false, registeredAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" } });
    expect(s.registry.getStatus(s.hubId)).toBe("registered");
    const row = s.db.select().from(agentConfig).get()!;
    expect(row.keyRef).toMatch(/^sec_/);
    expect(JSON.stringify(row)).not.toContain(KEY_A);
    expect(JSON.stringify(s.db.$client.prepare("SELECT * FROM agent_secrets").all())).not.toContain(KEY_A);
    expect(JSON.stringify(r)).not.toMatch(/agent-a|fake-key|sec_/);
    expect(s.registry.getCredentials(s.hubId)).toEqual({ endpointUrl: URL_A, key: KEY_A });
  });

  it("the probe is called before anything is stored, with the given URL and key", async () => {
    const s = setup();
    s.probe.mockImplementationOnce(async () => {
      expect(s.db.select().from(agentSecrets).all()).toEqual([]);
      return "ok";
    });
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A });
    expect(s.probe).toHaveBeenCalledWith(URL_A, KEY_A, undefined);
  });

  it("telemetry is off unless asked for", async () => {
    const s = setup();
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A });
    expect(s.registry.view(s.hubId).telemetryEnabled).toBe(false);
    const t = setup();
    await t.registry.register(t.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A, telemetryEnabled: true });
    expect(t.registry.view(t.hubId).telemetryEnabled).toBe(true);
  });

  it("re-registering with a new key replaces the old one, and the old secret is deleted", async () => {
    const s = setup();
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A });
    await s.registry.register(s.hubId, { endpointUrl: URL_B, plaintextKey: KEY_B });
    expect(s.registry.getCredentials(s.hubId)).toEqual({ endpointUrl: URL_B, key: KEY_B });
    expect(s.db.select().from(agentSecrets).all()).toHaveLength(1);
  });

  it("re-registering with a failing probe leaves the working agent as it was", async () => {
    const s = setup();
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A });
    const before = dump(s);
    const r = await s.registry.register(s.hubId, { endpointUrl: URL_B, plaintextKey: "bad" });
    expect(isAgentEndpointError(r)).toBe(true);
    expect(dump(s)).toBe(before);
    expect(s.registry.getStatus(s.hubId)).toBe("registered");
  });

  it("a non-https URL is refused by the real probe and nothing is stored", async () => {
    const s = setup({ probe: undefined });
    const real = createAgentRegistry({ db: s.db, secrets: s.secrets });
    const r = await real.register(s.hubId, { endpointUrl: "http://agent.example.test/v1", plaintextKey: KEY_A });
    expect(r).toMatchObject({ code: "ENDPOINT_ERROR", httpStatus: null });
    expect(s.db.select().from(agentConfig).all()).toEqual([]); // not even a failed row: an http URL is never stored
    expect(real.getStatus(s.hubId)).toBe("unregistered");
  });

  it("if saving fails half way, nothing is left behind and the old agent stays", async () => {
    const s = setup();
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A });
    const before = dump(s);
    const broken = { ...s.secrets, remove: () => { throw new Error("disk full"); } };
    const reg = createAgentRegistry({ db: s.db, secrets: broken, probe: s.probe });
    const r = await reg.register(s.hubId, { endpointUrl: URL_B, plaintextKey: KEY_B });
    expect(r).toMatchObject({ code: "ENDPOINT_ERROR", message: "the agent settings could not be saved" });
    expect(dump(s)).toBe(before); // the new secret and row were rolled back together
  });
});

describe("update", () => {
  it("a failing probe leaves the old config active", async () => {
    const s = setup();
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A });
    const before = dump(s);
    const r = await s.registry.update(s.hubId, { endpointUrl: "https://broken.example.test/v1" });
    expect(isAgentEndpointError(r)).toBe(true);
    expect(dump(s)).toBe(before);
    expect(s.registry.getCredentials(s.hubId)).toEqual({ endpointUrl: URL_A, key: KEY_A });
  });

  it("a new endpoint is probed with the stored key, and kept when it passes", async () => {
    const s = setup();
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A });
    const r = await s.registry.update(s.hubId, { endpointUrl: URL_B });
    expect(r).toMatchObject({ code: "OK" });
    expect(s.probe).toHaveBeenLastCalledWith(URL_B, KEY_A, undefined);
    expect(s.registry.getCredentials(s.hubId)).toEqual({ endpointUrl: URL_B, key: KEY_A });
    expect(s.db.select().from(agentSecrets).all()).toHaveLength(1); // old copy of the key removed
  });

  it("a new key alone is probed against the current endpoint", async () => {
    const s = setup();
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A });
    await s.registry.update(s.hubId, { plaintextKey: KEY_B });
    expect(s.registry.getCredentials(s.hubId)).toEqual({ endpointUrl: URL_A, key: KEY_B });
  });

  it("turning telemetry on or off needs no probe", async () => {
    const s = setup();
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A });
    s.probe.mockClear();
    await s.registry.update(s.hubId, { telemetryEnabled: true });
    expect(s.probe).not.toHaveBeenCalled();
    expect(s.registry.view(s.hubId).telemetryEnabled).toBe(true);
  });

  it("there is nothing to update when no agent is registered", async () => {
    const s = setup();
    expect(await s.registry.update(s.hubId, { endpointUrl: URL_B })).toMatchObject({ code: "ENDPOINT_ERROR" });
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: "bad" });
    expect(await s.registry.update(s.hubId, { endpointUrl: URL_B })).toMatchObject({ message: "no agent is registered for this Hub" });
  });
});

describe("deregister", () => {
  it("deletes the config row, the encrypted key and the activity log", async () => {
    const s = setup();
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A });
    expect(s.registry.deregister(s.hubId)).toEqual({ removed: true, activityRowsPurged: 3 });
    expect(s.purge).toHaveBeenCalledWith(s.hubId);
    expect(s.db.select().from(agentConfig).all()).toEqual([]);
    expect(s.db.select().from(agentSecrets).all()).toEqual([]);
    expect(s.registry.getStatus(s.hubId)).toBe("unregistered");
    expect(s.registry.getCredentials(s.hubId)).toBeNull();
  });

  it("deregistering with nothing registered is harmless", () => {
    const s = setup();
    expect(s.registry.deregister(s.hubId)).toEqual({ removed: false, activityRowsPurged: 3 });
    const noLog = createAgentRegistry({ db: s.db, secrets: s.secrets });
    expect(noLog.deregister(s.hubId)).toEqual({ removed: false, activityRowsPurged: 0 });
  });

  it("a failed registration is cleared too", async () => {
    const s = setup();
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: "bad" });
    expect(s.registry.deregister(s.hubId).removed).toBe(true);
    expect(s.registry.getStatus(s.hubId)).toBe("unregistered");
  });
});

describe("statuses and boundaries", () => {
  it("unregistered, then validation-failed, then registered", async () => {
    const s = setup();
    expect(s.registry.getStatus(s.hubId)).toBe("unregistered");
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: "bad" });
    expect(s.registry.getStatus(s.hubId)).toBe("validation-failed");
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A });
    expect(s.registry.getStatus(s.hubId)).toBe("registered");
  });

  it("the view never shows the URL, the key or the key reference", async () => {
    const s = setup();
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY_A });
    const v = s.registry.view(s.hubId);
    expect(Object.keys(v).sort()).toEqual(["registeredAt", "status", "telemetryEnabled", "updatedAt"]);
    expect(JSON.stringify(v)).not.toMatch(/agent-a|fake-key|sec_/);
  });

  it("the agent layer writes no SQL and opens no database itself", () => {
    const dir = join(__dirname, "../src");
    const files = (function walk(d: string): string[] {
      return readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    })(dir).filter((f) => f.endsWith(".ts"));
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      expect(text, f).not.toMatch(/better-sqlite3|wa-sqlite|drizzle-orm|\.prepare\(|\.exec\(/);
    }
  });
});
