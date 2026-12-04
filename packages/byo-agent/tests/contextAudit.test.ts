// TASK-BYO-020 / ERP-060 (agent side): what an agent prompt may contain.
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { assembleAgentContext, contextSystemMessage, MAX_SECTION_ITEMS, MAX_TEXT, TOOL_SECTIONS } from "../src/context/assemble.js";
import { TOOL_MANIFEST } from "../src/tools/catalogue.js";

const PRIVATE = [
  "costOfGoods", "supplierMargin", "seatRoster", "billingHistory", "unitCost", "totalCost", "agentConfig", "keyRef",
  "endpointUrl", "email", "phone", "supplierDid", "margin", "unitPriceMinor", "totalMinor", "password", "apiKey",
];
const normalise = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
const PRIVATE_NORMALISED = new Set(PRIVATE.map(normalise));

function leaks(value: unknown, path = "$", seen = new Set<object>()): string[] {
  if (value === null || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  return Object.entries(value).flatMap(([k, v]) => [
    ...(PRIVATE_NORMALISED.has(normalise(k)) ? [`${path}.${k}`] : []),
    ...leaks(v, `${path}.${k}`, seen),
  ]);
}

const ME = "did:key:z6MkMe";
const user = { userId: ME, role: "staff" };

const hubStateWithEverythingPrivate = {
  hubName: "Mill",
  vertical: "Manufacturer",
  inventory: [
    { id: "i1", sku: "A", description: "Steel", qtyOnHand: 4, unit: "kg", updatedAt: "2026-12-01", costOfGoods: 10, unit_cost: 7, supplierDid: "did:key:z6MkSupplier", nested: { total_cost: 9 } },
  ],
  orders: [
    { id: "o1", userId: ME, status: "confirmed", currency: "ZAR", total: 2500, createdAt: "2026-12-01", supplierMargin: 0.3, lines: [{ unitCost: 5 }] },
    { id: "o2", customerDid: ME, status: "dispatched", currency: "ZAR", total: 100, placedAt: "2026-12-02" },
    { id: "o3", userId: "did:key:z6MkOther", status: "confirmed", total: 999, email: "other@example.com" },
  ],
  catalogue: [{ sku: "A", name: "Steel bar", price: 15, currency: "ZAR", available: true, costPrice: 8, margin: 0.4 }],
  seatRoster: [{ did: "did:key:z6MkOther", name: "Someone Else", email: "someone@example.com" }],
  billingHistory: [{ month: "2026-11", chargeZAR: 200 }],
  agentConfig: { endpointUrl: "https://llm.example", keyRef: "vault:abc" },
  keyRef: "vault:abc",
};
const SECRET_VALUES = /vault:abc|llm\.example|someone@example\.com|other@example\.com|Someone Else|chargeZAR|z6MkSupplier|z6MkOther/;

describe("assembleAgentContext", () => {
  for (const tool of [...TOOL_MANIFEST.map((t) => t.name), "anything_else", null]) {
    it(`never carries a private field or value into the prompt (${String(tool)})`, () => {
      const ctx = assembleAgentContext(hubStateWithEverythingPrivate, user, tool);
      expect(leaks(ctx)).toEqual([]);
      expect(JSON.stringify(ctx)).not.toMatch(SECRET_VALUES);
    });
  }

  it("names only the requesting user: id and role, no email", () => {
    const ctx = assembleAgentContext(hubStateWithEverythingPrivate, { ...user, email: "me@example.com" } as never, null);
    expect(ctx.requestingUser).toEqual({ userId: ME, role: "staff" });
    expect(JSON.stringify(ctx)).not.toContain("me@example.com");
  });

  it("carries the Hub name and vertical", () => {
    const ctx = assembleAgentContext(hubStateWithEverythingPrivate, user, null);
    expect(ctx).toMatchObject({ hubName: "Mill", vertical: "Manufacturer", toolName: null });
    expect(assembleAgentContext({ vertical: "Bakery" }, user, null).vertical).toBeNull();
  });

  it("keeps only the requesting user's own orders", () => {
    const ctx = assembleAgentContext(hubStateWithEverythingPrivate, user, null);
    expect(ctx.orders).toEqual([
      { orderId: "o1", status: "confirmed", currency: "ZAR", total: 2500, placedAt: "2026-12-01" },
      { orderId: "o2", status: "dispatched", currency: "ZAR", total: 100, placedAt: "2026-12-02" },
    ]);
    expect(assembleAgentContext(hubStateWithEverythingPrivate, { userId: "", role: "staff" }, null).orders).toEqual([]);
  });

  it("projects inventory and catalogue to their public fields", () => {
    const ctx = assembleAgentContext(hubStateWithEverythingPrivate, user, null);
    expect(ctx.inventory).toEqual([{ sku: "A", description: "Steel", qtyOnHand: 4, unit: "kg", updatedAt: "2026-12-01" }]);
    expect(ctx.catalogue).toEqual([{ sku: "A", name: "Steel bar", price: 15, currency: "ZAR", available: true }]);
  });

  it("gives each tool only its sections; an unknown tool gets none", () => {
    const inv = assembleAgentContext(hubStateWithEverythingPrivate, user, "get_inventory_levels");
    expect(inv.inventory).toHaveLength(1);
    expect(inv.orders).toBeUndefined();
    expect(inv.catalogue).toBeUndefined();
    const none = assembleAgentContext(hubStateWithEverythingPrivate, user, "anything_else");
    expect(Object.keys(none).sort()).toEqual(["hubName", "requestingUser", "toolName", "vertical"]);
    expect(assembleAgentContext(hubStateWithEverythingPrivate, user, "__proto__").inventory).toBeUndefined();
  });

  it("has a section entry for every manifest tool", () => {
    expect(Object.keys(TOOL_SECTIONS).sort()).toEqual(TOOL_MANIFEST.map((t) => t.name).sort());
  });

  it("keeps only plain values in allowed fields", () => {
    const ctx = assembleAgentContext({ inventory: [{ sku: { evil: true }, qtyOnHand: Number.NaN, description: "x".repeat(MAX_TEXT + 50), unit: "ea" }] }, user, "get_inventory_levels");
    expect(ctx.inventory).toEqual([{ description: "x".repeat(MAX_TEXT), unit: "ea" }]);
  });

  it("caps each section and says how many were left out", () => {
    const inventory = Array.from({ length: MAX_SECTION_ITEMS + 7 }, (_, i) => ({ sku: `S${i}`, qtyOnHand: i }));
    const ctx = assembleAgentContext({ inventory }, user, "get_inventory_levels");
    expect(ctx.inventory).toHaveLength(MAX_SECTION_ITEMS);
    expect(ctx.truncated).toEqual({ inventory: 7 });
  });

  it("handles junk input without throwing", () => {
    for (const s of [null, undefined, 42, "x", [], { inventory: "nope", orders: [null, 1, "x"], catalogue: {} }]) {
      expect(() => assembleAgentContext(s as never, user, null)).not.toThrow();
    }
  });

  it("does not change the Hub state it is given, and gives the same answer twice", () => {
    const snapshot = JSON.stringify(hubStateWithEverythingPrivate);
    const a = assembleAgentContext(hubStateWithEverythingPrivate, user, null);
    const b = assembleAgentContext(hubStateWithEverythingPrivate, user, null);
    expect(JSON.stringify(hubStateWithEverythingPrivate)).toBe(snapshot);
    expect(a).toEqual(b);
  });
});

describe("contextSystemMessage", () => {
  it("is a system message that marks the JSON as data and carries the context unchanged", () => {
    const ctx = assembleAgentContext(hubStateWithEverythingPrivate, user, null);
    const m = contextSystemMessage(ctx);
    expect(m.role).toBe("system");
    expect(m.content).toMatch(/data only/);
    expect(JSON.parse(m.content.slice(m.content.indexOf("{")))).toEqual(ctx);
  });
});

describe("assembleAgentContext fuzz (fast-check, 500 cases)", () => {
  const privateKey = fc.constantFrom(...PRIVATE, "unit_cost", "Cost-Of-Goods", "SUPPLIER_MARGIN", "key_ref");
  const anyKey = fc.oneof(fc.string(), privateKey, fc.constantFrom("sku", "qtyOnHand", "status", "userId", "customerDid", "id", "name", "price"));
  const value = fc.oneof(fc.string(), fc.double(), fc.boolean(), fc.constant(null), fc.constant(ME), fc.constant("vault:abc"));
  const record = fc.dictionary(anyKey, fc.oneof(value, fc.dictionary(anyKey, value)), { maxKeys: 8 });
  const hubState = fc.record({
    hubName: fc.oneof(fc.string(), value),
    vertical: fc.oneof(fc.constantFrom("Farm", "Eatery", "Nope"), value),
    inventory: fc.array(record, { maxLength: 10 }),
    orders: fc.array(record, { maxLength: 10 }),
    catalogue: fc.array(record, { maxLength: 10 }),
  }).chain((base) => fc.dictionary(privateKey, record, { maxKeys: 4 }).map((extra) => ({ ...extra, ...base })));
  const tool = fc.oneof(fc.constant(null), fc.constantFrom(...TOOL_MANIFEST.map((t) => t.name)), fc.string());

  it("never outputs a key from the private-field blocklist", () => {
    fc.assert(
      fc.property(hubState, tool, (state, t) => {
        expect(leaks(assembleAgentContext(state, user, t))).toEqual([]);
      }),
      { numRuns: 500 }
    );
  });
});
