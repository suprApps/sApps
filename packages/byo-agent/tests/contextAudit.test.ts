// TASK-ERP-060 (agent side): what an agent prompt may contain.
// assembleAgentContext is a stub today, so it returns nothing from the Hub. This test keeps the
// hard rule in place for when TASK-BYO-032 adds real per-tool projections: whatever it returns,
// no private field may appear, at any depth.
import { describe, it, expect } from "vitest";
import { assembleAgentContext } from "../src/context/assemble.js";

const PRIVATE = ["costOfGoods", "supplierMargin", "seatRoster", "billingHistory", "unitCost", "totalCost", "agentConfig", "keyRef"];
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

const hubStateWithEverythingPrivate = {
  inventory: [{ sku: "A", qtyOnHand: 4, costOfGoods: 10, unit_cost: 7 }],
  orders: [{ id: "o1", status: "confirmed", lines: [{ sku: "A", supplierMargin: 0.3, nested: { total_cost: 9 } }] }],
  seatRoster: [{ did: "did:key:z6MkOther", name: "Someone Else", email: "someone@example.com" }],
  billingHistory: [{ month: "2026-11", chargeZAR: 200 }],
  agentConfig: { endpoint: "https://llm.example", keyRef: "vault:abc" },
  keyRef: "vault:abc",
};

describe("assembleAgentContext", () => {
  const user = { did: "did:key:z6MkMe", role: "staff" };

  for (const tool of ["draft_purchase_order", "roll_up_bom_cost", "create_menu_item", "anything_else"]) {
    it(`never carries a private field into the prompt context (${tool})`, () => {
      const ctx = assembleAgentContext(hubStateWithEverythingPrivate, user, tool);
      expect(leaks(ctx)).toEqual([]);
      expect(JSON.stringify(ctx)).not.toMatch(/vault:abc|llm\.example|someone@example\.com|Someone Else|chargeZAR/);
    });
  }

  it("names only the requesting user, not the roster", () => {
    const ctx = assembleAgentContext(hubStateWithEverythingPrivate, user, "draft_purchase_order");
    expect(ctx.userContext).toEqual({ did: user.did, role: user.role });
  });

  it("does not change the Hub state it is given", () => {
    const snapshot = JSON.stringify(hubStateWithEverythingPrivate);
    assembleAgentContext(hubStateWithEverythingPrivate, user, "draft_purchase_order");
    expect(JSON.stringify(hubStateWithEverythingPrivate)).toBe(snapshot);
  });
});
