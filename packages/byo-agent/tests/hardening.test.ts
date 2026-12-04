// TASK-BYO-060: BYO-Agent security hardening checklist, as tests that run on every PR.
import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createHubDb, runMigrations, billingEvents, activityLog as activityLogTable } from "@sapps/hub-tenancy/db";
import { createHub, createSecretStore, secretKeyFromSigner, createActivityLogStore, activityLogKeyFromSigner, getAgentConfig } from "@sapps/hub-tenancy";
import { PublicHubMetadataSchema } from "@sapps/shared-schemas";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";
import { createAgentRegistry } from "../src/registration/agentConfig.js";
import { createActivityLog } from "../src/logging/activityLog.js";
import { createAgentGateway } from "../src/gateway.js";
import { createToolDispatcher, type DomainApi } from "../src/routing/dispatcher.js";
import { assembleAgentContext } from "../src/context/assemble.js";
import { TOOL_MANIFEST } from "../src/tools/catalogue.js";

const SRC = path.resolve(__dirname, "../src");
const KEY = "fake-key-for-tests-only";
const URL_A = "https://agent-a.example.test/v1/chat/completions";
const AGENT_WORDS = /token|model|latency|agent|prompt|inference|llm/i;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith(".ts") ? [full] : [];
  });
}

function setup() {
  const db = createHubDb(":memory:");
  runMigrations(db);
  const signer = keyPairSigner(generateKeyPair());
  const hubId = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid: () => ({ did: publicKeyToDID(signer.publicKey) }) }).hubId;
  const secrets = createSecretStore(db, secretKeyFromSigner(signer));
  const store = createActivityLogStore(db, activityLogKeyFromSigner(signer));
  const log = createActivityLog({ db, store });
  const registry = createAgentRegistry({ db, secrets, activityLog: log, probe: async () => "ok" as const });
  const api = Object.fromEntries(TOOL_MANIFEST.map((t) => [t.name, vi.fn(() => ({ ok: true }))])) as unknown as DomainApi;
  const gateway = createAgentGateway({ domainApi: api, isTelemetryEnabled: log.isEnabled, activityLog: log });
  return { db, hubId, registry, gateway, store };
}

describe("BYO-060 checklist", () => {
  it("agentConfig never holds the plaintext key, in the row or as JSON", async () => {
    const s = setup();
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY });
    const config = getAgentConfig(s.db, s.hubId)!;
    expect(JSON.stringify(config)).not.toContain(KEY);
    expect(config.keyRef).toMatch(/^sec_/);
    const everything = JSON.stringify(s.db.$client.prepare("SELECT * FROM agent_config").all()) + JSON.stringify(s.db.$client.prepare("SELECT ref, hub_id, created_at FROM agent_secrets").all());
    expect(everything).not.toContain(KEY);
    expect(JSON.stringify(s.registry.view(s.hubId))).not.toMatch(/agent-a|sec_|fake-key/);
  });

  it("no AgentEndpointError is built from a variable that could hold the URL or key", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/endpointError\(([^;]*?)\)\s*[;,)]/g)) {
        const args = m[1]!;
        // Allowed: a status (number, null, response.status, or a variable named status) and a string literal message.
        if (/\$\{|url|endpoint(?!Error)|key|creds|body|text|message\s*[,)]/i.test(args.replace(/"[^"]*"|'[^']*'/g, '""'))) {
          offenders.push(`${path.relative(SRC, file)}: endpointError(${args})`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("no file in the agent layer uses a database driver", () => {
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, "utf8");
      for (const banned of ["better-sqlite3", "wa-sqlite", "drizzle-orm", ".prepare(", "$client"]) {
        expect(text.includes(banned), `${path.relative(SRC, file)} uses ${banned}`).toBe(false);
      }
    }
  });

  it("no billing event column refers to agent activity", () => {
    const s = setup();
    const columns = (s.db.$client.prepare("PRAGMA table_info(billing_events)").all() as { name: string }[]).map((c) => c.name);
    expect(columns.length).toBeGreaterThan(0);
    expect(columns.filter((c) => AGENT_WORDS.test(c))).toEqual([]);
    expect(Object.keys(billingEvents).filter((k) => AGENT_WORDS.test(k))).toEqual([]);
  });

  it("nothing the DHT announces can name an agent", () => {
    const keys = Object.keys(PublicHubMetadataSchema.shape);
    expect(keys.filter((k) => AGENT_WORDS.test(k))).toEqual([]);
  });

  it("activity_log rows cannot be changed or plainly deleted", () => {
    const s = setup();
    s.store.append(s.hubId, { toolName: "draft_purchase_order", status: "success", durationMs: 1 }, 1);
    expect(() => s.db.update(activityLogTable).set({ createdAt: 2 }).run()).toThrow(/append-only/);
    expect(() => s.db.delete(activityLogTable).run()).toThrow(/append-only/);
  });

  it("telemetry is off by default: a fresh registration and 10 tool calls write zero rows", async () => {
    const s = setup();
    await s.registry.register(s.hubId, { endpointUrl: URL_A, plaintextKey: KEY });
    expect(s.registry.view(s.hubId).telemetryEnabled).toBe(false);
    const session = s.gateway.init(s.hubId, "Manufacturer", "online");
    for (let i = 0; i < 10; i++) {
      await s.gateway.handleToolCall(session, { toolName: "get_inventory_levels", params: {} });
    }
    expect(s.store.count(s.hubId)).toBe(0);
  });
});

describe("BYO-060 performance (timed; vitest bench gives the detail)", () => {
  it("assembleAgentContext with 10 000 inventory records takes under 50 ms", () => {
    const hubState = { inventory: Array.from({ length: 10_000 }, (_, i) => ({ sku: `S${i}`, qtyOnHand: i, unitCost: 1 })) };
    const user = { userId: "did:key:z6MkMe", role: "staff" };
    assembleAgentContext(hubState, user, "get_inventory_levels"); // warm up
    const runs = Array.from({ length: 5 }, () => {
      const t = performance.now();
      assembleAgentContext(hubState, user, "get_inventory_levels");
      return performance.now() - t;
    }).sort((a, b) => a - b);
    expect(runs[2]!).toBeLessThan(50);
  });

  it("tool argument validation takes under 5 ms per call", () => {
    const api = Object.fromEntries(TOOL_MANIFEST.map((t) => [t.name, () => null])) as unknown as DomainApi;
    const d = createToolDispatcher(api);
    const params = { supplierDID: "did:key:z6MkS", lines: Array.from({ length: 50 }, (_, i) => ({ productId: `P${i}`, quantity: 1, unitPrice: 2 })) };
    for (let i = 0; i < 50; i++) d.validate("draft_purchase_order", params); // warm up
    const n = 500;
    const t = performance.now();
    for (let i = 0; i < n; i++) expect(d.validate("draft_purchase_order", params)).toBe("ok");
    expect((performance.now() - t) / n).toBeLessThan(5);
  });
});
