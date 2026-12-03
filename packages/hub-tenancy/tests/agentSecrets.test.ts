// TASK-TEN-021: the encrypted secret store and agent config rows.
import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { createHubDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { agentConfig, agentSecrets } from "../src/db/schema.js";
import { createHub } from "../src/lifecycle/provisioning.js";
import { createSecretStore, secretKeyFromSigner, SecretNotFound, SecretUnreadable } from "../src/agent/secrets.js";
import { getAgentConfig, saveAgentConfig, deleteAgentConfig } from "../src/agent/agentConfig.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";

const KEY = "fake-agent-key-value-for-tests";
function setup() {
  const db = createHubDb(":memory:");
  runMigrations(db);
  const signer = keyPairSigner(generateKeyPair());
  const hub = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid: () => ({ did: publicKeyToDID(signer.publicKey) }) });
  return { db, signer, hubId: hub.hubId, store: createSecretStore(db, secretKeyFromSigner(signer)) };
}

describe("secret store", () => {
  it("stores only ciphertext, and gives the plaintext back", () => {
    const { db, hubId, store } = setup();
    const ref = store.put(hubId, KEY);
    expect(ref).toMatch(/^sec_/);
    const row = db.select().from(agentSecrets).where(eq(agentSecrets.ref, ref)).get()!;
    expect(Buffer.from(row.ciphertext).toString("utf8")).not.toContain(KEY);
    expect(JSON.stringify(db.$client.prepare("SELECT * FROM agent_secrets").all())).not.toContain(KEY);
    expect(row.iv.length).toBe(12);
    expect(store.reveal(hubId, ref)).toBe(KEY);
  });

  it("every secret gets a new nonce, so the same key never gives the same ciphertext", () => {
    const { db, hubId, store } = setup();
    const a = store.put(hubId, KEY);
    const b = store.put(hubId, KEY);
    const rows = db.select().from(agentSecrets).all();
    expect(a).not.toBe(b);
    expect(Buffer.from(rows[0]!.iv).equals(Buffer.from(rows[1]!.iv))).toBe(false);
    expect(Buffer.from(rows[0]!.ciphertext).equals(Buffer.from(rows[1]!.ciphertext))).toBe(false);
  });

  it("the store key is the same on every start for the same Hub, and different for another Hub", () => {
    const s = keyPairSigner(generateKeyPair());
    expect(Buffer.from(secretKeyFromSigner(s)).equals(Buffer.from(secretKeyFromSigner(s)))).toBe(true);
    expect(Buffer.from(secretKeyFromSigner(s)).equals(Buffer.from(secretKeyFromSigner(keyPairSigner(generateKeyPair()))))).toBe(false);
    expect(secretKeyFromSigner(s)).toHaveLength(32);
  });

  it("a store opened again with the same Hub key reads its secrets; with another Hub's key it cannot", () => {
    const { db, signer, hubId, store } = setup();
    const ref = store.put(hubId, KEY);
    expect(createSecretStore(db, secretKeyFromSigner(signer)).reveal(hubId, ref)).toBe(KEY);
    const stranger = createSecretStore(db, secretKeyFromSigner(keyPairSigner(generateKeyPair())));
    expect(() => stranger.reveal(hubId, ref)).toThrow(SecretUnreadable);
  });

  it("a ciphertext moved to another ref or tampered with is refused, not misread", () => {
    const { db, hubId, store } = setup();
    const a = store.put(hubId, KEY);
    const b = store.put(hubId, "another-fake-key");
    const rowA = db.select().from(agentSecrets).where(eq(agentSecrets.ref, a)).get()!;
    db.$client.prepare("UPDATE agent_secrets SET iv = ?, ciphertext = ? WHERE ref = ?").run(rowA.iv, rowA.ciphertext, b);
    expect(() => store.reveal(hubId, b)).toThrow(SecretUnreadable);

    const flipped = Buffer.from(rowA.ciphertext);
    flipped[0] = flipped[0]! ^ 1;
    db.$client.prepare("UPDATE agent_secrets SET ciphertext = ? WHERE ref = ?").run(flipped, a);
    expect(() => store.reveal(hubId, a)).toThrow(SecretUnreadable);
  });

  it("a secret is only revealed for its own Hub", () => {
    const { db, hubId, store, signer } = setup();
    const other = createHub(db, { name: "Other", vertical: "Farm" }, { issueDid: () => ({ did: publicKeyToDID(generateKeyPair().publicKey) }) });
    void signer;
    const ref = store.put(hubId, KEY);
    expect(() => store.reveal(other.hubId, ref)).toThrow(SecretNotFound);
    expect(() => store.reveal(hubId, "sec_nope")).toThrow(SecretNotFound);
  });

  it("remove and removeAllFor delete secrets, and say how many", () => {
    const { db, hubId, store } = setup();
    const a = store.put(hubId, KEY);
    store.put(hubId, "k2");
    expect(store.remove(a)).toBe(true);
    expect(store.remove(a)).toBe(false);
    expect(store.removeAllFor(hubId)).toBe(1);
    expect(db.select().from(agentSecrets).all()).toEqual([]);
  });

  it("refuses a bad store key and an empty secret", () => {
    const { db, hubId, store } = setup();
    expect(() => createSecretStore(db, new Uint8Array(16))).toThrow(RangeError);
    expect(() => store.put(hubId, "")).toThrow(TypeError);
  });

  it("zeroing the caller's copy of the store key does not break the store", () => {
    const { db, signer, hubId } = setup();
    const key = secretKeyFromSigner(signer);
    const store = createSecretStore(db, key);
    const ref = store.put(hubId, KEY);
    key.fill(0);
    expect(store.reveal(hubId, ref)).toBe(KEY);
  });
});

describe("agent config rows", () => {
  const at = "2026-12-01T10:00:00.000Z";

  it("save, read back, replace, delete", () => {
    const { db, hubId, store } = setup();
    expect(getAgentConfig(db, hubId)).toBeNull();
    const keyRef = store.put(hubId, KEY);
    saveAgentConfig(db, { hubId, endpointUrl: "https://agent.example.test/v1", keyRef, telemetryEnabled: false, status: "registered", registeredAt: at, updatedAt: at });
    expect(getAgentConfig(db, hubId)).toMatchObject({ status: "registered", keyRef, telemetryEnabled: false });
    saveAgentConfig(db, { hubId, endpointUrl: "https://agent2.example.test/v1", keyRef, telemetryEnabled: true, status: "registered", registeredAt: at, updatedAt: at });
    expect(getAgentConfig(db, hubId)!.endpointUrl).toBe("https://agent2.example.test/v1");
    expect(db.select().from(agentConfig).all()).toHaveLength(1);
    expect(deleteAgentConfig(db, hubId)).toBe(true);
    expect(deleteAgentConfig(db, hubId)).toBe(false);
    expect(getAgentConfig(db, hubId)).toBeNull();
  });

  it("the row holds a reference, never the key", () => {
    const { db, hubId, store } = setup();
    const keyRef = store.put(hubId, KEY);
    saveAgentConfig(db, { hubId, endpointUrl: "https://agent.example.test/v1", keyRef, telemetryEnabled: false, status: "registered", registeredAt: at, updatedAt: at });
    expect(JSON.stringify(getAgentConfig(db, hubId))).not.toContain(KEY);
  });

  it("the database refuses: http URLs, a registered row with no key, a failed row with a key, an unknown status", () => {
    const { db, hubId, store } = setup();
    const keyRef = store.put(hubId, KEY);
    const raw = (endpoint: string, key: string | null, status: string) =>
      () => db.$client.prepare("INSERT OR REPLACE INTO agent_config (hub_id, endpoint_url, key_ref, telemetry_enabled, status, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run(hubId, endpoint, key, status, at);
    expect(raw("http://agent.example.test", keyRef, "registered")).toThrow(/CHECK/);
    expect(raw("https://agent.example.test", null, "registered")).toThrow(/CHECK/);
    expect(raw("https://agent.example.test", keyRef, "validation-failed")).toThrow(/CHECK/);
    expect(raw("https://agent.example.test", keyRef, "paused")).toThrow(/CHECK/);
    expect(raw("https://agent.example.test", "sec_missing", "registered")).toThrow(/FOREIGN KEY/);
  });

  it("the schema refuses the same shapes before the database sees them", () => {
    const { db, hubId } = setup();
    const base = { hubId, endpointUrl: "https://agent.example.test/v1", keyRef: null, telemetryEnabled: false, status: "validation-failed" as const, registeredAt: null, updatedAt: at };
    expect(() => saveAgentConfig(db, { ...base, endpointUrl: "http://agent.example.test" })).toThrow();
    expect(() => saveAgentConfig(db, { ...base, status: "registered" })).toThrow();
    expect(() => saveAgentConfig(db, { ...base, extra: 1 } as never)).toThrow();
    expect(saveAgentConfig(db, base).status).toBe("validation-failed");
  });

  it("billing events have no agent field, and agent config has no billing field", () => {
    const { db } = setup();
    const cols = (t: string) => (db.$client.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols("billing_events").filter((c) => /agent|token|model|latency|key/i.test(c))).toEqual([]);
    expect(cols("agent_config").filter((c) => /charge|billing|seat/i.test(c))).toEqual([]);
  });
});
