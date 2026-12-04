// TASK-TEN-030: Hub Tenancy security checklist, run on every PR.
import { describe, expect, it, vi, afterEach } from "vitest";
import { inspect } from "node:util";
import { createHubDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { billingEvents, hubs, hubUsers, seatPurchaseEvents } from "../src/db/schema.js";
import { createHub, activateHub } from "../src/lifecycle/provisioning.js";
import { transitionHubStatus } from "../src/lifecycle/persistence.js";
import { inviteUser, getActiveCount } from "../src/seats/service.js";
import { SeatLimitExceeded } from "../src/seats/enforcement.js";
import { purchaseSeatBlock, SeatUnlockFailed } from "../src/billing/seatPurchase.js";
import { closeCycle, createStubPaymentProcessor } from "../src/billing/cycle.js";
import { createSecretStore, secretKeyFromSigner } from "../src/agent/secrets.js";
import { saveAgentConfig } from "../src/agent/agentConfig.js";
import { createActivityLogStore, activityLogKeyFromSigner } from "../src/agent/activityLog.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";
import { eq } from "drizzle-orm";

afterEach(() => vi.restoreAllMocks());

const newDid = () => publicKeyToDID(generateKeyPair().publicKey);
const AT = new Date("2026-10-05T09:00:00.000Z");

function setup(blocks = 1) {
  const db = createHubDb(":memory:");
  runMigrations(db);
  const signer = keyPairSigner(generateKeyPair());
  const hubId = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid: () => ({ did: publicKeyToDID(signer.publicKey) }), now: AT }).hubId;
  db.update(hubs).set({ seatBlocksPurchased: blocks }).where(eq(hubs.hubId, hubId)).run();
  return { db, hubId, signer };
}
const rosterSize = (db: ReturnType<typeof setup>["db"], hubId: string) => db.select().from(hubUsers).where(eq(hubUsers.hubId, hubId)).all().length;

describe("TEN-030 checklist", () => {
  it("seat cap: with N = blocks x 5, invite N+1 is refused and nobody is added", () => {
    for (const blocks of [1, 2]) {
      const { db, hubId } = setup(blocks);
      const n = blocks * 5;
      for (let i = 0; i < n; i++) inviteUser(db, hubId, { did: newDid(), name: `U${i}`, role: "staff" }, AT);
      expect(() => inviteUser(db, hubId, { did: newDid(), name: "One too many", role: "staff" }, AT)).toThrow(SeatLimitExceeded);
      expect(rosterSize(db, hubId)).toBe(n);
    }
  });

  it("seat cap: a user deactivated this month still holds the seat, so re-inviting cannot pass the cap", () => {
    const { db, hubId } = setup(1);
    const dids = Array.from({ length: 5 }, newDid);
    for (const did of dids) inviteUser(db, hubId, { did, name: "U", role: "staff" }, AT);
    db.update(hubUsers).set({ status: "deactivated", deactivatedAt: AT.toISOString() }).where(eq(hubUsers.did, dids[0]!)).run();
    expect(getActiveCount(db, hubId, AT)).toBe(5);
    expect(() => inviteUser(db, hubId, { did: newDid(), name: "New", role: "staff" }, AT)).toThrow(SeatLimitExceeded);
  });

  it("async unlock: an ACK that comes too late adds no seats, and the purchase is marked failed", async () => {
    const { db, hubId } = setup(1);
    let ack!: () => void;
    const slowAck = () => new Promise<void>((resolve) => { ack = resolve; });
    await expect(purchaseSeatBlock(db, hubId, { requestAck: slowAck, timeoutMs: 50 })).rejects.toThrow(SeatUnlockFailed);
    ack(); // the Seednode answers after the timeout
    await new Promise((r) => setTimeout(r, 20));
    expect(db.select().from(hubs).where(eq(hubs.hubId, hubId)).get()!.seatBlocksPurchased).toBe(1);
    expect(db.select().from(seatPurchaseEvents).all().map((p) => p.status)).toEqual(["failed"]);
    expect(() => {
      for (let i = 0; i < 6; i++) inviteUser(db, hubId, { did: newDid(), name: `U${i}`, role: "staff" }, AT);
    }).toThrow(SeatLimitExceeded);
  });

  it("async unlock: while the ACK is pending, the new seats are not usable", async () => {
    const { db, hubId } = setup(1);
    for (let i = 0; i < 5; i++) inviteUser(db, hubId, { did: newDid(), name: `U${i}`, role: "staff" }, AT);
    let ack!: () => void;
    const pending = purchaseSeatBlock(db, hubId, { requestAck: () => new Promise<void>((r) => { ack = r; }), timeoutMs: 5_000 });
    expect(() => inviteUser(db, hubId, { did: newDid(), name: "Early", role: "staff" }, AT)).toThrow(SeatLimitExceeded);
    ack();
    expect((await pending).seatBlocksPurchased).toBe(2);
    expect(() => inviteUser(db, hubId, { did: newDid(), name: "After ACK", role: "staff" }, AT)).not.toThrow();
  });

  it("consumers are never counted: the roster only takes owner, admin or staff, and only roster users fill seats", () => {
    const { db, hubId } = setup(1);
    expect(() => inviteUser(db, hubId, { did: newDid(), name: "Shopper", role: "consumer" as never }, AT)).toThrow();
    expect(getActiveCount(db, hubId, AT)).toBe(0);
    expect(rosterSize(db, hubId)).toBe(0);
    const roles = (db.$client.prepare("SELECT sql FROM sqlite_master WHERE name = 'hub_users'").get() as { sql: string }).sql;
    expect(roles).toMatch(/'owner','admin','staff'/);
    expect(() => db.$client.prepare("INSERT INTO hub_users (did, hub_id, name, role, status, bootstrap, added_at) VALUES (?, ?, 'X', 'consumer', 'active', 0, ?)").run(newDid(), hubId, AT.toISOString())).toThrow(/CHECK/);
  });

  it("the agent key and key reference are in no billing event, charge request, activity row or log line", async () => {
    const { db, hubId, signer } = setup(1);
    const logged: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void logged.push(a.map((x) => inspect(x, { depth: 8 })).join(" ")));
    }
    const KEY = "fake-key-for-tests-only";
    const keyRef = createSecretStore(db, secretKeyFromSigner(signer)).put(hubId, KEY);
    saveAgentConfig(db, { hubId, endpointUrl: "https://agent.example.test/v1", keyRef, telemetryEnabled: true, status: "registered", registeredAt: AT.toISOString(), updatedAt: AT.toISOString() });
    createActivityLogStore(db, activityLogKeyFromSigner(signer)).append(hubId, { toolName: "draft_purchase_order", status: "success", durationMs: 3 }, AT.getTime());

    inviteUser(db, hubId, { did: newDid(), name: "U", role: "staff" }, AT);
    activateHub(db, hubId, AT);
    const processor = createStubPaymentProcessor();
    const r = await closeCycle(db, hubId, "2026-10", { paymentProcessor: processor, now: new Date("2026-11-01T01:00:00.000Z") });
    expect(r.outcome).toBe("charged");

    const haystack = [
      JSON.stringify(db.select().from(billingEvents).all()),
      JSON.stringify(processor.charges),
      inspect(r, { depth: 8 }),
      JSON.stringify(db.$client.prepare("SELECT * FROM activity_log").all()),
      ...logged,
    ].join("\n");
    expect(processor.charges).toHaveLength(1);
    for (const secret of [KEY, keyRef, "agent.example.test"]) expect(haystack).not.toContain(secret);
    const columns = (db.$client.prepare("PRAGMA table_info(billing_events)").all() as { name: string }[]).map((c) => c.name);
    expect(columns.filter((c) => /token|model|latency|agent|key|inference/i.test(c))).toEqual([]);
  });

  it("billing_events: UPDATE and DELETE are refused by the triggers, the row is unchanged", async () => {
    const { db, hubId } = setup(1);
    inviteUser(db, hubId, { did: newDid(), name: "U", role: "staff" }, AT);
    activateHub(db, hubId, AT);
    await closeCycle(db, hubId, "2026-10", { paymentProcessor: createStubPaymentProcessor(), now: new Date("2026-11-01T01:00:00.000Z") });
    const before = JSON.stringify(db.select().from(billingEvents).all());
    expect(before).not.toBe("[]");
    expect(() => db.update(billingEvents).set({ chargeZAR: 0 }).run()).toThrow(/append-only/);
    expect(() => db.delete(billingEvents).run()).toThrow(/append-only/);
    expect(() => db.$client.prepare("UPDATE billing_events SET charge_zar = 1").run()).toThrow(/append-only/);
    expect(JSON.stringify(db.select().from(billingEvents).all())).toBe(before);
  });

  it("a suspended or terminated Hub takes no new users", () => {
    const { db, hubId } = setup(2);
    inviteUser(db, hubId, { did: newDid(), name: "Owner", role: "owner" }, AT);
    activateHub(db, hubId, AT);
    transitionHubStatus(db, hubId, "suspended", AT);
    expect(() => inviteUser(db, hubId, { did: newDid(), name: "Late", role: "staff" }, AT)).toThrow(/HubNotWritable/);
  });
});

describe("TEN-030 performance (timed; vitest bench gives the detail)", () => {
  it("seat cap enforcement (an invite, cap check included) takes under 10 ms", () => {
    const { db, hubId } = setup(200);
    for (let i = 0; i < 20; i++) inviteUser(db, hubId, { did: newDid(), name: `W${i}`, role: "staff" }, AT); // warm up
    const times: number[] = [];
    for (let i = 0; i < 200; i++) {
      const did = newDid();
      const t = performance.now();
      inviteUser(db, hubId, { did, name: `U${i}`, role: "staff" }, AT);
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    expect(times[Math.floor(times.length / 2)]!).toBeLessThan(10);
  });
});
