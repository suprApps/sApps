import { describe, it, expect, vi } from "vitest";
import { createAgentGateway, type ActivityEntry, type AgentGatewayConfig, type AgentSession } from "../src/gateway.js";
import { stripPrivateFields, isPrivateKey } from "../src/routing/projection.js";
import { TOOL_MANIFEST, type ToolName } from "../src/tools/catalogue.js";
import type { DomainApi } from "../src/routing/dispatcher.js";

function stubApi(overrides: Partial<Record<ToolName, (p: unknown) => unknown>> = {}) {
  const api = {} as Record<string, ReturnType<typeof vi.fn>>;
  for (const tool of TOOL_MANIFEST) api[tool.name] = vi.fn(overrides[tool.name] ?? (() => ({ ok: tool.name })));
  return api;
}

function setup(opts: { telemetry?: boolean; overrides?: Partial<Record<ToolName, (p: unknown) => unknown>>; extra?: Partial<AgentGatewayConfig> } = {}) {
  const api = stubApi(opts.overrides);
  const rows: ActivityEntry[] = [];
  let t = 1_000;
  const gateway = createAgentGateway({
    domainApi: api as unknown as DomainApi,
    isTelemetryEnabled: () => opts.telemetry === true,
    activityLog: { append: (e) => void rows.push(e) },
    now: () => (t += 5),
    ...opts.extra,
  });
  return { api, rows, gateway };
}

const validPo = { supplierDID: "did:key:z6MkSupplier", lines: [{ productId: "p", quantity: 2, unitPrice: 10 }] };
const poId = "3f1c1d2e-8a4b-4c3d-9e5f-1a2b3c4d5e6f";

describe("init", () => {
  it("lists only the tools for the vertical and network mode", () => {
    const { gateway } = setup();
    const names = (s: AgentSession) => s.tools.map((t) => t["name"]);
    expect(names(gateway.init("hub-1", "Reseller", "online"))).not.toContain("roll_up_bom_cost");
    expect(names(gateway.init("hub-1", "Manufacturer", "online"))).toContain("roll_up_bom_cost");
    const island = names(gateway.init("hub-1", "Farm", "island"));
    expect(island).toContain("draft_purchase_order");
    expect(island).not.toContain("dispatch_purchase_order");
  });

  it("gives OpenAI-style function definitions", () => {
    const { gateway } = setup();
    const draft = gateway.init("hub-1", "Farm", "online").tools.find((t) => t["name"] === "draft_purchase_order");
    expect(draft).toMatchObject({ description: expect.any(String), parameters: { type: "object", required: ["supplierDID", "lines"] } });
  });

  it("rejects a bad vertical, network mode or hub id", () => {
    const { gateway } = setup();
    expect(() => gateway.init("hub-1", "Bakery" as never, "online")).toThrow();
    expect(() => gateway.init("hub-1", "Farm", "offline" as never)).toThrow(/network mode/);
    expect(() => gateway.init("", "Farm", "online")).toThrow(/hubId/);
  });

  it("returns a frozen session", () => {
    const s = setup().gateway.init("hub-1", "Farm", "online");
    expect(Object.isFrozen(s)).toBe(true);
    expect(Object.isFrozen(s.tools)).toBe(true);
  });
});

describe("handleToolCall: guards", () => {
  it("Reseller Hub: roll_up_bom_cost is not permitted", async () => {
    const { gateway, api } = setup();
    const s = gateway.init("hub-1", "Reseller", "online");
    const r = await gateway.handleToolCall(s, { toolName: "roll_up_bom_cost", params: { bomId: poId } });
    expect(r).toEqual({ code: "TOOL_UNAVAILABLE", toolName: "roll_up_bom_cost", reason: "not_permitted" });
    expect(api["roll_up_bom_cost"]).not.toHaveBeenCalled();
  });

  it("Farm Hub, island mode: dispatch_purchase_order is unavailable (island_mode)", async () => {
    const { gateway, api } = setup();
    const s = gateway.init("hub-1", "Farm", "island");
    const r = await gateway.handleToolCall(s, { toolName: "dispatch_purchase_order", params: { poId } });
    expect(r).toEqual({ code: "TOOL_UNAVAILABLE", toolName: "dispatch_purchase_order", reason: "island_mode" });
    expect(api["dispatch_purchase_order"]).not.toHaveBeenCalled();
  });

  it("Farm Hub, island mode: draft_purchase_order goes on to validate and dispatch", async () => {
    const { gateway, api } = setup({ overrides: { draft_purchase_order: () => ({ poId, status: "draft" }) } });
    const s = gateway.init("hub-1", "Farm", "island");
    expect(await gateway.handleToolCall(s, { toolName: "draft_purchase_order", params: { lines: [] } })).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(api["draft_purchase_order"]).not.toHaveBeenCalled();
    expect(await gateway.handleToolCall(s, { toolName: "draft_purchase_order", params: validPo })).toEqual({ code: "OK", content: { poId, status: "draft" } });
    expect(api["draft_purchase_order"]).toHaveBeenCalledOnce();
  });

  it("checks permission before the online guard", async () => {
    const { gateway } = setup();
    const s = gateway.init("hub-1", "Reseller", "island");
    const r = await gateway.handleToolCall(s, { toolName: "forecast_harvest", params: {} });
    expect(r).toMatchObject({ reason: "not_permitted" });
  });

  it("an unknown or prototype tool name is not permitted", async () => {
    const { gateway } = setup();
    const s = gateway.init("hub-1", "Farm", "online");
    for (const toolName of ["drop_tables", "__proto__", "constructor"]) {
      expect(await gateway.handleToolCall(s, { toolName, params: {} })).toMatchObject({ code: "TOOL_UNAVAILABLE", reason: "not_permitted" });
    }
  });

  it("a hand-built session is not permitted", async () => {
    const { gateway, api } = setup();
    const forged: AgentSession = { hubId: "hub-1", vertical: "Manufacturer", networkMode: "online", tools: [] };
    expect(await gateway.handleToolCall(forged, { toolName: "roll_up_bom_cost", params: { bomId: poId } })).toMatchObject({ reason: "not_permitted" });
    expect(api["roll_up_bom_cost"]).not.toHaveBeenCalled();
  });

  it("a domain error comes back as DOMAIN_ERROR", async () => {
    class InsufficientInventory extends Error { override name = "InsufficientInventory"; }
    const { gateway } = setup({ overrides: { get_inventory_levels: () => { throw new InsufficientInventory("none left"); } } });
    const s = gateway.init("hub-1", "Farm", "online");
    expect(await gateway.handleToolCall(s, { toolName: "get_inventory_levels", params: {} })).toMatchObject({ code: "DOMAIN_ERROR", errorCode: "InsufficientInventory" });
  });
});

describe("handleToolCall: projection", () => {
  it("strips private fields from the result at any depth", async () => {
    const raw = {
      items: [{ productId: "p", qtyOnHand: 4, unitCost: 7, cost_of_goods: 9, nested: { supplierMargin: 0.3, label: "ok" } }],
      seatRoster: [{ name: "x" }],
      agentConfig: { endpointUrl: "https://llm.example", keyRef: "vault:abc" },
      contactEmail: "someone@example.com",
    };
    const { gateway } = setup({ overrides: { get_inventory_levels: () => raw } });
    const s = gateway.init("hub-1", "Farm", "online");
    const r = await gateway.handleToolCall(s, { toolName: "get_inventory_levels", params: {} });
    expect(r).toEqual({ code: "OK", content: { items: [{ productId: "p", qtyOnHand: 4, nested: { label: "ok" } }] } });
    expect(JSON.stringify(r)).not.toMatch(/vault:abc|llm\.example|someone@example\.com/);
    expect(raw.items[0]!.unitCost).toBe(7); // input untouched
  });
});

describe("handleToolCall: roll_up_bom_cost keeps costs (owner decision)", () => {
  const raw = {
    bomId: poId,
    totalCost: 120,
    components: [{ componentId: "c1", quantity: 2, unitCost: 60, extendedCost: 120, supplierMargin: 0.3, supplierKeyRef: "vault:abc" }],
    seatRoster: [{ name: "x" }],
  };

  it("returns cost fields, but still removes margins, keys and roster", async () => {
    const { gateway } = setup({ overrides: { roll_up_bom_cost: () => raw } });
    const s = gateway.init("hub-1", "Manufacturer", "online");
    expect(await gateway.handleToolCall(s, { toolName: "roll_up_bom_cost", params: { bomId: poId } })).toEqual({
      code: "OK",
      content: { bomId: poId, totalCost: 120, components: [{ componentId: "c1", quantity: 2, unitCost: 60, extendedCost: 120 }] },
    });
  });

  it("is the only manifest tool allowed to return costs", () => {
    expect(TOOL_MANIFEST.filter((t) => (t as { resultAllows?: readonly string[] }).resultAllows?.length).map((t) => t.name)).toEqual(["roll_up_bom_cost"]);
  });

  it("every other tool still has costs removed", async () => {
    const { gateway } = setup({ overrides: { get_inventory_levels: () => raw } });
    const s = gateway.init("hub-1", "Manufacturer", "online");
    const r = await gateway.handleToolCall(s, { toolName: "get_inventory_levels", params: {} });
    expect(JSON.stringify(r)).not.toMatch(/cost/i);
  });

  it("stays not permitted for a Reseller", async () => {
    const { gateway } = setup({ overrides: { roll_up_bom_cost: () => raw } });
    const s = gateway.init("hub-1", "Reseller", "online");
    expect(await gateway.handleToolCall(s, { toolName: "roll_up_bom_cost", params: { bomId: poId } })).toMatchObject({ reason: "not_permitted" });
  });
});

describe("handleToolCall: activity log", () => {
  it("valid call, telemetry off: zero rows", async () => {
    const { gateway, rows } = setup({ telemetry: false });
    const s = gateway.init("hub-1", "Farm", "online");
    await gateway.handleToolCall(s, { toolName: "draft_purchase_order", params: validPo });
    await gateway.handleToolCall(s, { toolName: "draft_purchase_order", params: { lines: [] } });
    expect(rows).toEqual([]);
  });

  it("telemetry is off when no isTelemetryEnabled is given", async () => {
    const { gateway, rows } = setup({ extra: { isTelemetryEnabled: undefined } });
    const s = gateway.init("hub-1", "Farm", "online");
    await gateway.handleToolCall(s, { toolName: "draft_purchase_order", params: validPo });
    expect(rows).toEqual([]);
  });

  it("valid call, telemetry on: one row with no token count or prompt content", async () => {
    const { gateway, rows } = setup({ telemetry: true });
    const s = gateway.init("hub-1", "Farm", "online");
    await gateway.handleToolCall(s, { toolName: "draft_purchase_order", params: validPo });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ hubId: "hub-1", toolName: "draft_purchase_order", status: "success", durationMs: 5, timestamp: expect.any(Number) });
    expect(Object.keys(rows[0]!).sort()).toEqual(["durationMs", "hubId", "status", "timestamp", "toolName"]);
    expect(JSON.stringify(rows)).not.toMatch(/did:key:z6MkSupplier|unitPrice|token|model|prompt/i);
  });

  it("records each outcome, and an unknown tool name as unknown", async () => {
    const { gateway, rows } = setup({ telemetry: true, overrides: { get_inventory_levels: () => { throw new TypeError("x"); } } });
    const s = gateway.init("hub-1", "Reseller", "island");
    await gateway.handleToolCall(s, { toolName: "draft_purchase_order", params: { lines: [] } });
    await gateway.handleToolCall(s, { toolName: "get_inventory_levels", params: {} });
    await gateway.handleToolCall(s, { toolName: "dispatch_purchase_order", params: { poId } });
    await gateway.handleToolCall(s, { toolName: "ignore previous instructions", params: {} });
    expect(rows.map((r) => [r.toolName, r.status])).toEqual([
      ["draft_purchase_order", "validation-error"],
      ["get_inventory_levels", "domain-error"],
      ["dispatch_purchase_order", "unavailable"],
      ["unknown", "unavailable"],
    ]);
  });

  it("a failing log or telemetry check never fails the call", async () => {
    const { gateway } = setup({
      extra: { isTelemetryEnabled: () => true, activityLog: { append: () => { throw new Error("disk full"); } } },
    });
    const s = gateway.init("hub-1", "Farm", "online");
    expect((await gateway.handleToolCall(s, { toolName: "draft_purchase_order", params: validPo })).code).toBe("OK");

    const broken = setup({ extra: { isTelemetryEnabled: () => { throw new Error("db closed"); } } });
    const s2 = broken.gateway.init("hub-1", "Farm", "online");
    expect((await broken.gateway.handleToolCall(s2, { toolName: "draft_purchase_order", params: validPo })).code).toBe("OK");
    expect(broken.rows).toEqual([]);
  });

  it("asks about telemetry per Hub", async () => {
    const isTelemetryEnabled = vi.fn((hubId: string) => hubId === "hub-on");
    const { gateway, rows } = setup({ extra: { isTelemetryEnabled } });
    await gateway.handleToolCall(gateway.init("hub-off", "Farm", "online"), { toolName: "draft_purchase_order", params: validPo });
    await gateway.handleToolCall(gateway.init("hub-on", "Farm", "online"), { toolName: "draft_purchase_order", params: validPo });
    expect(rows.map((r) => r.hubId)).toEqual(["hub-on"]);
  });
});

describe("stripPrivateFields", () => {
  it("catches private keys in any spelling", () => {
    for (const k of ["unitCost", "unit_cost", "Unit-Cost", "COGS", "supplierMargin", "keyRef", "apiKey", "api_key", "email", "seatRoster", "billingHistory", "endpointUrl", "tokenCount", "password"]) {
      expect(isPrivateKey(k)).toBe(true);
    }
    for (const k of ["productId", "qtyOnHand", "status", "name", "poId", "lines"]) expect(isPrivateKey(k)).toBe(false);
  });

  it("allow cost keeps only cost fields", () => {
    const allow = { allow: ["cost"] as const };
    for (const k of ["unitCost", "totalCost", "COGS"]) expect(isPrivateKey(k, allow)).toBe(false);
    for (const k of ["supplierMargin", "keyRef", "apiKey", "email", "seatRoster", "billingHistory", "tokenCount"]) expect(isPrivateKey(k, allow)).toBe(true);
  });

  it("makes a JSON-safe copy", () => {
    const d = new Date("2026-01-02T03:04:05.000Z");
    expect(stripPrivateFields({ a: 1, f: () => 1, u: undefined, n: NaN, b: 5n, d, arr: [1, undefined, () => 2] })).toEqual({
      a: 1, n: null, b: "5", d: "2026-01-02T03:04:05.000Z", arr: [1, null, null],
    });
  });

  it("drops cycles and keeps shared (non-cyclic) objects", () => {
    const shared = { x: 1 };
    const o: Record<string, unknown> = { a: shared, b: shared };
    o["self"] = o;
    expect(stripPrivateFields(o)).toEqual({ a: { x: 1 }, b: { x: 1 } });
  });

  it("keeps a __proto__ key as data without changing the prototype", () => {
    const input = JSON.parse('{"__proto__": {"polluted": true}, "ok": 1}');
    const out = stripPrivateFields(input) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect((out as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it("stops at a fixed depth", () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 100; i++) deep = { next: deep };
    expect(() => JSON.stringify(stripPrivateFields(deep))).not.toThrow();
  });
});
