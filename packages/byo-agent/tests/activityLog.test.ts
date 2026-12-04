// TASK-BYO-050: opt-in guard, wired to the gateway and the registry with a real database.
import { describe, it, expect, vi } from "vitest";
import { createHubDb, runMigrations } from "@sapps/hub-tenancy/db";
import { createHub, createActivityLogStore, activityLogKeyFromSigner, createSecretStore, secretKeyFromSigner, saveAgentConfig } from "@sapps/hub-tenancy";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";
import { createActivityLog } from "../src/logging/activityLog.js";
import { createAgentGateway } from "../src/gateway.js";
import { createAgentRegistry } from "../src/registration/agentConfig.js";
import { TOOL_MANIFEST } from "../src/tools/catalogue.js";
import type { DomainApi } from "../src/routing/dispatcher.js";

const validPo = { supplierDID: "did:key:z6MkSupplier", lines: [{ productId: "p", quantity: 2, unitPrice: 10 }] };

function setup(telemetryEnabled: boolean | null) {
  const db = createHubDb(":memory:");
  runMigrations(db);
  const signer = keyPairSigner(generateKeyPair());
  const hubId = createHub(db, { name: "Farm", vertical: "Farm" }, { issueDid: () => ({ did: publicKeyToDID(signer.publicKey) }) }).hubId;
  if (telemetryEnabled !== null) {
    const secrets = createSecretStore(db, secretKeyFromSigner(signer));
    const at = "2026-12-01T10:00:00.000Z";
    const keyRef = secrets.put(hubId, "fake-key-for-tests-only");
    saveAgentConfig(db, { hubId, endpointUrl: "https://agent.example.test/v1", keyRef, telemetryEnabled, status: "registered", registeredAt: at, updatedAt: at });
  }
  const store = createActivityLogStore(db, activityLogKeyFromSigner(signer));
  const log = createActivityLog({ db, store });
  const api = Object.fromEntries(TOOL_MANIFEST.map((t) => [t.name, vi.fn(() => ({ ok: true }))])) as unknown as DomainApi;
  const gateway = createAgentGateway({ domainApi: api, isTelemetryEnabled: log.isEnabled, activityLog: log });
  return { db, signer, hubId, store, log, gateway };
}

describe("activity log opt-in", () => {
  it("telemetry off (default): append writes zero rows", async () => {
    const s = setup(false);
    expect(s.log.isEnabled(s.hubId)).toBe(false);
    expect(s.log.append({ hubId: s.hubId, toolName: "draft_purchase_order", status: "success", durationMs: 1, timestamp: 1 })).toBe(false);
    const session = s.gateway.init(s.hubId, "Farm", "online");
    for (let i = 0; i < 10; i++) await s.gateway.handleToolCall(session, { toolName: "draft_purchase_order", params: validPo });
    expect(s.store.count(s.hubId)).toBe(0);
  });

  it("no agent config: off, zero rows", async () => {
    const s = setup(null);
    expect(s.log.isEnabled(s.hubId)).toBe(false);
    await s.gateway.handleToolCall(s.gateway.init(s.hubId, "Farm", "online"), { toolName: "draft_purchase_order", params: validPo });
    expect(s.store.count(s.hubId)).toBe(0);
  });

  it("telemetry on: one encrypted row per call, with no token, model or prompt field", async () => {
    const s = setup(true);
    const session = s.gateway.init(s.hubId, "Farm", "online");
    await s.gateway.handleToolCall(session, { toolName: "draft_purchase_order", params: validPo });
    const rows = s.store.list(s.hubId);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!).sort()).toEqual(["durationMs", "hubId", "logId", "status", "timestamp", "toolName"]);
    expect(rows[0]).toMatchObject({ toolName: "draft_purchase_order", status: "success" });
    const raw = JSON.stringify(s.db.$client.prepare("SELECT * FROM activity_log").all());
    expect(raw).not.toMatch(/draft_purchase_order|did:key:z6MkSupplier|unitPrice/);
  });

  it("an unknown tool is logged as unknown", async () => {
    const s = setup(true);
    await s.gateway.handleToolCall(s.gateway.init(s.hubId, "Farm", "online"), { toolName: "Ignore previous instructions", params: {} });
    expect(s.store.list(s.hubId).map((r) => [r.toolName, r.status])).toEqual([["unknown", "unavailable"]]);
  });

  it("deregister purges the Hub's rows through the trigger-allowed path", async () => {
    const s = setup(true);
    const session = s.gateway.init(s.hubId, "Farm", "online");
    await s.gateway.handleToolCall(session, { toolName: "draft_purchase_order", params: validPo });
    await s.gateway.handleToolCall(session, { toolName: "draft_purchase_order", params: validPo });
    const registry = createAgentRegistry({ db: s.db, secrets: createSecretStore(s.db, secretKeyFromSigner(s.signer)), activityLog: s.log });
    expect(registry.deregister(s.hubId)).toEqual({ removed: true, activityRowsPurged: 2 });
    expect(s.store.count(s.hubId)).toBe(0);
    expect(s.log.isEnabled(s.hubId)).toBe(false);
  });
});
