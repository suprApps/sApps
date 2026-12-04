// TASK-BYO-060 benchmarks. Run: pnpm -F @sapps/byo-agent bench
// Targets: assembleAgentContext (10 000 records) < 50 ms; tool argument validation < 5 ms per call.
// The pass/fail check for both targets is in tests/hardening.test.ts, which runs in CI.
import { bench, describe } from "vitest";
import { assembleAgentContext } from "../src/context/assemble.js";
import { createToolDispatcher, type DomainApi } from "../src/routing/dispatcher.js";
import { TOOL_MANIFEST } from "../src/tools/catalogue.js";

const hubState = { inventory: Array.from({ length: 10_000 }, (_, i) => ({ sku: `S${i}`, qtyOnHand: i, unitCost: 1 })) };
const user = { userId: "did:key:z6MkMe", role: "staff" };
const api = Object.fromEntries(TOOL_MANIFEST.map((t) => [t.name, () => null])) as unknown as DomainApi;
const dispatcher = createToolDispatcher(api);
const params = { supplierDID: "did:key:z6MkS", lines: Array.from({ length: 50 }, (_, i) => ({ productId: `P${i}`, quantity: 1, unitPrice: 2 })) };

describe("BYO-Agent", () => {
  bench("assembleAgentContext, 10 000 inventory records", () => {
    assembleAgentContext(hubState, user, "get_inventory_levels");
  });
  bench("validate draft_purchase_order, 50 lines", () => {
    dispatcher.validate("draft_purchase_order", params);
  });
});
