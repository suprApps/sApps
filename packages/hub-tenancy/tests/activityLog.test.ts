// TASK-BYO-050 (storage side): encrypted, append-only activity log.
import { describe, it, expect } from "vitest";
import { createHubDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { activityLog } from "../src/db/schema.js";
import { createHub } from "../src/lifecycle/provisioning.js";
import { createActivityLogStore, activityLogKeyFromSigner, ActivityRowUnreadable } from "../src/agent/activityLog.js";
import { secretKeyFromSigner } from "../src/agent/secrets.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";

function setup() {
  const db = createHubDb(":memory:");
  runMigrations(db);
  const signer = keyPairSigner(generateKeyPair());
  const mk = (name: string) => createHub(db, { name, vertical: "Farm" }, { issueDid: () => ({ did: publicKeyToDID(keyPairSigner(generateKeyPair()).publicKey) }) }).hubId;
  const hubId = mk("Farm A");
  const otherHubId = mk("Farm B");
  return { db, signer, hubId, otherHubId, store: createActivityLogStore(db, activityLogKeyFromSigner(signer)) };
}

const entry = { toolName: "draft_purchase_order", status: "success" as const, durationMs: 12 };

describe("activity log store", () => {
  it("appends and reads back, oldest first", () => {
    const { hubId, store } = setup();
    store.append(hubId, entry, 2_000);
    store.append(hubId, { ...entry, status: "validation-error", durationMs: 3 }, 1_000);
    expect(store.list(hubId).map((r) => [r.timestamp, r.status, r.durationMs])).toEqual([
      [1_000, "validation-error", 3],
      [2_000, "success", 12],
    ]);
    expect(store.count(hubId)).toBe(2);
  });

  it("stores tool name, status and duration only as ciphertext", () => {
    const { db, hubId, store } = setup();
    store.append(hubId, entry, 1_000);
    const raw = JSON.stringify(db.$client.prepare("SELECT * FROM activity_log").all());
    expect(raw).not.toContain("draft_purchase_order");
    expect(raw).not.toContain("success");
    const cols = (db.$client.prepare("PRAGMA table_info(activity_log)").all() as { name: string }[]).map((c) => c.name);
    expect(cols.sort()).toEqual(["ciphertext", "created_at", "hub_id", "iv", "log_id"]);
    expect(cols.join(",")).not.toMatch(/token|model|prompt|response|cost/i);
  });

  it("refuses any extra field, such as a token count or prompt", () => {
    const { hubId, store } = setup();
    expect(() => store.append(hubId, { ...entry, tokenCount: 10 } as never, 1)).toThrow();
    expect(() => store.append(hubId, { ...entry, prompt: "hello" } as never, 1)).toThrow();
    expect(() => store.append(hubId, { ...entry, toolName: "Ignore previous instructions" }, 1)).toThrow();
    expect(() => store.append(hubId, { ...entry, durationMs: -1 }, 1)).toThrow();
    expect(() => store.append(hubId, entry, Number.NaN)).toThrow();
  });

  it("UPDATE is refused by the trigger", () => {
    const { db, hubId, store } = setup();
    store.append(hubId, entry, 1_000);
    expect(() => db.update(activityLog).set({ createdAt: 5 }).run()).toThrow(/append-only/);
    expect(() => db.$client.prepare("UPDATE activity_log SET hub_id = hub_id").run()).toThrow(/append-only/);
  });

  it("a plain DELETE is refused; purge removes only that Hub's rows", () => {
    const { db, hubId, otherHubId, store } = setup();
    store.append(hubId, entry, 1);
    store.append(hubId, entry, 2);
    store.append(otherHubId, entry, 3);
    expect(() => db.delete(activityLog).run()).toThrow(/append-only/);
    expect(store.purge(hubId)).toBe(2);
    expect(store.count(hubId)).toBe(0);
    expect(store.count(otherHubId)).toBe(1);
    // the marker is gone again, so deletes are blocked once more
    expect(() => db.delete(activityLog).run()).toThrow(/append-only/);
    expect(db.$client.prepare("SELECT count(*) AS n FROM activity_log_purge").get()).toEqual({ n: 0 });
  });

  it("a row cannot be read with another key, or after being moved to another Hub", () => {
    const { db, hubId, otherHubId, store } = setup();
    store.append(hubId, entry, 1);
    const wrongKey = createActivityLogStore(db, activityLogKeyFromSigner(keyPairSigner(generateKeyPair())));
    expect(() => wrongKey.list(hubId)).toThrow(ActivityRowUnreadable);
    // copy the row's bytes under the other Hub
    const row = db.select().from(activityLog).get()!;
    db.insert(activityLog).values({ ...row, logId: "00000000-0000-4000-8000-000000000000", hubId: otherHubId }).run();
    expect(() => store.list(otherHubId)).toThrow(ActivityRowUnreadable);
  });

  it("uses a key unrelated to the secret store key", () => {
    const signer = keyPairSigner(generateKeyPair());
    expect(Buffer.from(activityLogKeyFromSigner(signer)).equals(Buffer.from(secretKeyFromSigner(signer)))).toBe(false);
    expect(Buffer.from(activityLogKeyFromSigner(signer)).equals(Buffer.from(activityLogKeyFromSigner(signer)))).toBe(true);
  });

  it("refuses a key that is not 32 bytes", () => {
    const { db } = setup();
    expect(() => createActivityLogStore(db, new Uint8Array(16))).toThrow(RangeError);
  });
});
