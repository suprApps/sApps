import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { createToolDispatcher, cleanDomainMessage, describeThrown, type DomainApi } from "../src/routing/dispatcher.js";
import { TOOL_MANIFEST, type ToolName } from "../src/tools/catalogue.js";
import { toolsForVertical, type AgentTool } from "../src/tools/manifest.js";
import { VerticalSchema } from "@sapps/shared-schemas";

class InsufficientInventory extends Error {
  constructor(detail: string) {
    super(`InsufficientInventory: ${detail}`);
    this.name = "InsufficientInventory";
  }
}

function stubApi(overrides: Partial<Record<ToolName, (p: unknown) => unknown>> = {}): DomainApi {
  const api = {} as Record<string, (p: unknown) => unknown>;
  for (const tool of TOOL_MANIFEST) api[tool.name] = overrides[tool.name] ?? vi.fn(() => ({ ok: tool.name }));
  return api as unknown as DomainApi;
}

const validPo = { supplierDID: "x", lines: [{ productId: "p", quantity: 1, unitPrice: 10 }] };

describe("TOOL_MANIFEST", () => {
  it("has the 11 tools from the design, each name once", () => {
    const names = TOOL_MANIFEST.map((t) => t.name);
    expect(names).toHaveLength(11);
    expect(new Set(names).size).toBe(11);
  });

  it("only uses real verticals", () => {
    for (const tool of TOOL_MANIFEST) for (const v of tool.allowedVerticals) expect(VerticalSchema.parse(v)).toBe(v);
  });

  it("gates by vertical as the design says", () => {
    const names = (v: Parameters<typeof toolsForVertical>[1], online = true) =>
      toolsForVertical(TOOL_MANIFEST, v, online).map((t) => t.name);
    expect(names("Reseller")).not.toContain("roll_up_bom_cost");
    expect(names("Manufacturer")).toContain("roll_up_bom_cost");
    expect(names("RealEstate")).toContain("generate_lease_draft");
    expect(names("RealEstate")).not.toContain("create_menu_item");
    expect(names("Eatery")).toContain("create_menu_item");
    expect(names("Farm")).toContain("forecast_harvest");
    expect(names("Farm", false)).not.toContain("dispatch_purchase_order");
    expect(names("Farm", false)).toContain("draft_purchase_order");
  });
});

describe("validate", () => {
  const d = createToolDispatcher(stubApi());

  it("rejects an empty lines array with a min-size issue", () => {
    const r = d.validate("draft_purchase_order", { lines: [] });
    expect(r).not.toBe("ok");
    if (r === "ok") return;
    expect(r.code).toBe("VALIDATION_ERROR");
    expect(r.toolName).toBe("draft_purchase_order");
    const lineIssue = r.issues.find((i) => i.path[0] === "lines");
    expect(lineIssue?.code).toBe("too_small");
    expect(r.issues.some((i) => i.path[0] === "supplierDID")).toBe(true);
  });

  it("accepts a valid draft purchase order", () => {
    expect(d.validate("draft_purchase_order", validPo)).toBe("ok");
  });

  it("rejects an unknown tool name", () => {
    const r = d.validate("drop_all_tables", {});
    expect(r).toMatchObject({ code: "VALIDATION_ERROR", toolName: "drop_all_tables" });
  });

  it("rejects prototype names as unknown tools", () => {
    for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(d.validate(name, {})).toMatchObject({ code: "VALIDATION_ERROR" });
    }
  });

  it("rejects non-object params", () => {
    for (const p of [null, undefined, 42, "x", []]) {
      expect(d.validate("draft_purchase_order", p)).toMatchObject({ code: "VALIDATION_ERROR" });
    }
  });

  it("does not echo input values back in issues", () => {
    const r = d.validate("draft_purchase_order", { supplierDID: 123456789, lines: [] });
    expect(JSON.stringify(r)).not.toContain("123456789");
  });
});

describe("dispatch", () => {
  it("calls the handler with parsed params and returns OK", async () => {
    const handler = vi.fn(() => ({ poId: "po-1", status: "draft" }));
    const d = createToolDispatcher(stubApi({ draft_purchase_order: handler }));
    const r = await d.dispatch("draft_purchase_order", { ...validPo, extra: "dropped" });
    expect(r).toEqual({ code: "OK", content: { poId: "po-1", status: "draft" } });
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0]).toEqual([validPo]);
  });

  it("awaits async handlers", async () => {
    const d = createToolDispatcher(stubApi({ get_inventory_levels: async () => [{ productId: "p", qty: 3 }] }));
    expect(await d.dispatch("get_inventory_levels", {})).toEqual({ code: "OK", content: [{ productId: "p", qty: 3 }] });
  });

  it("never calls the handler when validation fails", async () => {
    const handler = vi.fn();
    const d = createToolDispatcher(stubApi({ draft_purchase_order: handler }));
    const r = await d.dispatch("draft_purchase_order", { lines: [] });
    expect(r.code).toBe("VALIDATION_ERROR");
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns VALIDATION_ERROR for an unknown tool without calling anything", async () => {
    const api = stubApi();
    const d = createToolDispatcher(api);
    expect((await d.dispatch("__proto__", {})).code).toBe("VALIDATION_ERROR");
    for (const tool of TOOL_MANIFEST) expect(api[tool.name]).not.toHaveBeenCalled();
  });

  it("wraps a thrown domain error, with no stack trace in the message", async () => {
    const d = createToolDispatcher(
      stubApi({ draft_purchase_order: () => { throw new InsufficientInventory("p needs 5, has 2"); } })
    );
    const r = await d.dispatch("draft_purchase_order", validPo);
    expect(r).toEqual({
      code: "DOMAIN_ERROR",
      toolName: "draft_purchase_order",
      errorCode: "InsufficientInventory",
      message: "InsufficientInventory: p needs 5, has 2",
    });
    const text = JSON.stringify(r);
    expect(text).not.toMatch(/\n\s+at /);
    expect(text).not.toContain("dispatcher.test");
    expect(text).not.toContain("stack");
  });

  it("wraps a rejected promise the same way", async () => {
    const d = createToolDispatcher(
      stubApi({ get_inventory_levels: async () => { throw new InsufficientInventory("none"); } })
    );
    expect(await d.dispatch("get_inventory_levels", {})).toMatchObject({ code: "DOMAIN_ERROR", errorCode: "InsufficientInventory" });
  });

  it("hides the message of runtime and driver errors", async () => {
    const sqlite = Object.assign(new Error("SQLITE_CONSTRAINT: secret_table.private_col at C:\\hub\\data.db"), { name: "SqliteError" });
    for (const thrown of [new TypeError("cannot read x of undefined"), sqlite, new Error("plain"), "a string", { name: "Fake" }, null]) {
      const d = createToolDispatcher(stubApi({ draft_purchase_order: () => { throw thrown; } }));
      expect(await d.dispatch("draft_purchase_order", validPo)).toEqual({
        code: "DOMAIN_ERROR", toolName: "draft_purchase_order", errorCode: "InternalError", message: "the operation failed",
      });
    }
  });

  it("returns frozen error objects", async () => {
    const d = createToolDispatcher(stubApi({ draft_purchase_order: () => { throw new InsufficientInventory("x"); } }));
    expect(Object.isFrozen(await d.dispatch("draft_purchase_order", validPo))).toBe(true);
  });
});

describe("createToolDispatcher", () => {
  it("refuses a domain API that is missing a handler", () => {
    const api = stubApi() as unknown as Record<string, unknown>;
    delete api["roll_up_bom_cost"];
    expect(() => createToolDispatcher(api as unknown as DomainApi)).toThrow(/roll_up_bom_cost/);
  });

  it("refuses a handler that comes only from the prototype", () => {
    const proto = stubApi();
    const api = Object.create(proto) as DomainApi;
    expect(() => createToolDispatcher(api)).toThrow(/no domain handler/);
  });

  it("refuses a manifest with a duplicate name", () => {
    const t: AgentTool = { name: "a", description: "a", parameters: z.object({}), allowedVerticals: ["Farm"], requiresOnline: false };
    const api = { a: () => 1 } as unknown as DomainApi;
    expect(() => createToolDispatcher(api, [t, t])).toThrow(/duplicate/);
  });
});

describe("DomainApi types (checked by tsconfig.test.json)", () => {
  it("gives each handler its tool's parsed params", () => {
    const po: DomainApi["draft_purchase_order"] = (p) => p.lines[0]?.productId;
    // @ts-expect-error a purchase order has no bomId
    const wrong: DomainApi["draft_purchase_order"] = (p) => p.bomId;
    const bom: DomainApi["roll_up_bom_cost"] = (p) => p.bomId.length;
    expect([po, wrong, bom].every((f) => typeof f === "function")).toBe(true);
  });
});

describe("cleanDomainMessage / describeThrown", () => {
  it("keeps one line and removes file paths", () => {
    expect(cleanDomainMessage("Bad thing\n    at foo (/srv/hub/src/x.ts:1:2)")).toBe("Bad thing");
    expect(cleanDomainMessage("failed reading C:\\Users\\hub\\db.sqlite now")).toBe("failed reading [path] now");
    expect(cleanDomainMessage("failed reading /var/lib/hub/db.sqlite now")).toBe("failed reading [path] now");
    expect(cleanDomainMessage("see file:///opt/hub/a.js")).toBe("see [path]");
  });

  it("keeps ordinary text such as ratios and dates", () => {
    expect(cleanDomainMessage("needs 5/10 units by 2026/01/02")).toBe("needs 5/10 units by 2026/01/02");
  });

  it("caps the length at 200 characters", () => {
    expect(cleanDomainMessage("x".repeat(500))).toHaveLength(200);
  });

  it("refuses odd error names", () => {
    const e = new Error("m");
    e.name = "has spaces <script>";
    expect(describeThrown(e).errorCode).toBe("InternalError");
  });

  it("uses the name when the message is empty", () => {
    const e = new InsufficientInventory("");
    e.message = "";
    expect(describeThrown(e)).toEqual({ errorCode: "InsufficientInventory", message: "InsufficientInventory" });
  });
});

describe("static check", () => {
  it("dispatcher.ts imports no database driver", () => {
    const src = readFileSync(path.resolve(__dirname, "../src/routing/dispatcher.ts"), "utf8");
    for (const banned of ["better-sqlite3", "wa-sqlite", "drizzle"]) expect(src).not.toContain(banned);
  });
});
