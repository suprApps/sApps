// TASK-BYO-030: the four typed errors.
import { describe, it, expect, expectTypeOf } from "vitest";
import { z } from "zod";
import {
  toolUnavailable, validationError, domainError, endpointError, isAgentError, isAgentEndpointError, assertNever,
  AGENT_ERROR_CODES, type AgentError, type AgentErrorCode,
} from "../src/routing/errors.js";
import type { AgentToolResult } from "../src/tools/manifest.js";

/**
 * Compile-time check: this switch has no `default`. If a fifth error code is added and not handled
 * here, `assertNever(e)` stops compiling (typecheck fails in CI).
 */
function describeError(e: AgentError): string {
  switch (e.code) {
    case "TOOL_UNAVAILABLE":
      return `${e.toolName}: ${e.reason}`;
    case "VALIDATION_ERROR":
      return `${e.toolName}: ${e.issues.length} issue(s)`;
    case "DOMAIN_ERROR":
      return `${e.toolName}: ${e.errorCode}`;
    case "ENDPOINT_ERROR":
      return `endpoint: ${e.httpStatus ?? "no reply"}`;
    default:
      return assertNever(e);
  }
}

/** The same, with no default at all: TypeScript accepts it only because every case returns. */
function codeOnly(e: AgentError): AgentErrorCode {
  switch (e.code) {
    case "TOOL_UNAVAILABLE": return e.code;
    case "VALIDATION_ERROR": return e.code;
    case "DOMAIN_ERROR": return e.code;
    case "ENDPOINT_ERROR": return e.code;
  }
}

const zodIssues = () => {
  const r = z.object({ qty: z.number().positive(), sku: z.string() }).safeParse({ qty: -1, sku: 42, secretCost: 999 });
  if (r.success) throw new Error("expected failure");
  return r.error.issues;
};

describe("the four errors", () => {
  it("each has its literal code and only its own fields", () => {
    expect(toolUnavailable("roll_up_bom_cost", "not_permitted")).toEqual({ code: "TOOL_UNAVAILABLE", toolName: "roll_up_bom_cost", reason: "not_permitted" });
    expect(toolUnavailable("draft_purchase_order", "island_mode").reason).toBe("island_mode");
    expect(domainError("draft_purchase_order", "InsufficientInventory", "not enough stock")).toEqual({
      code: "DOMAIN_ERROR", toolName: "draft_purchase_order", errorCode: "InsufficientInventory", message: "not enough stock",
    });
    expect(endpointError(401, "the endpoint refused the API key")).toEqual({ code: "ENDPOINT_ERROR", httpStatus: 401, message: "the endpoint refused the API key" });
    expect(endpointError(null, "no reply").httpStatus).toBeNull();
  });

  it("a validation error keeps the path and message of each issue, and drops the input values", () => {
    const e = validationError("draft_purchase_order", zodIssues());
    expect(e.code).toBe("VALIDATION_ERROR");
    expect(e.issues.map((i) => i.path.join("."))).toEqual(["qty", "sku"]);
    for (const i of e.issues) expect(Object.keys(i).sort()).toEqual(["code", "message", "path"]);
    expect(JSON.stringify(e)).not.toMatch(/-1|42|999|secretCost/); // the values the agent sent are not echoed
  });

  it("they are plain data: not Error objects, no stack, frozen, and survive JSON unchanged", () => {
    const all: AgentError[] = [
      toolUnavailable("t", "island_mode"), validationError("t", zodIssues()), domainError("t", "X", "m"), endpointError(500, "m"),
    ];
    for (const e of all) {
      expect(e).not.toBeInstanceOf(Error);
      expect(Object.getPrototypeOf(e)).toBe(Object.prototype);
      expect("stack" in e).toBe(false);
      expect(Object.isFrozen(e)).toBe(true);
      expect(JSON.parse(JSON.stringify(e))).toEqual(e);
    }
    const v = all[1] as Extract<AgentError, { code: "VALIDATION_ERROR" }>;
    expect(Object.isFrozen(v.issues)).toBe(true);
    expect(() => { (v.issues as unknown as unknown[]).push({}); }).toThrow();
  });

  it("an endpoint error has no field for the URL or the key", () => {
    expect(Object.keys(endpointError(401, "m")).sort()).toEqual(["code", "httpStatus", "message"]);
  });
});

describe("checks", () => {
  it("isAgentError is true for the four, false for successes and look-alikes", () => {
    for (const e of [toolUnavailable("t", "not_permitted"), validationError("t", []), domainError("t", "X", "m"), endpointError(null, "m")]) {
      expect(isAgentError(e)).toBe(true);
    }
    for (const v of [null, undefined, 1, "TOOL_UNAVAILABLE", {}, { code: "OK", content: 1 }, { code: "SOMETHING_ELSE" }, new Error("x")]) {
      expect(isAgentError(v)).toBe(false);
    }
  });

  it("isAgentEndpointError picks out only the endpoint error", () => {
    expect(isAgentEndpointError(endpointError(500, "m"))).toBe(true);
    expect(isAgentEndpointError(domainError("t", "X", "m"))).toBe(false);
    expect(isAgentEndpointError("ok")).toBe(false);
  });

  it("the list of codes matches the union, one each", () => {
    expect([...AGENT_ERROR_CODES].sort()).toEqual(["DOMAIN_ERROR", "ENDPOINT_ERROR", "TOOL_UNAVAILABLE", "VALIDATION_ERROR"]);
    expectTypeOf<(typeof AGENT_ERROR_CODES)[number]>().toEqualTypeOf<AgentErrorCode>();
  });
});

describe("exhaustive switch", () => {
  it("every code is handled; nothing reaches the never branch", () => {
    expect(describeError(toolUnavailable("t", "island_mode"))).toBe("t: island_mode");
    expect(describeError(validationError("t", zodIssues()))).toBe("t: 2 issue(s)");
    expect(describeError(domainError("t", "InsufficientInventory", "m"))).toBe("t: InsufficientInventory");
    expect(describeError(endpointError(null, "m"))).toBe("endpoint: no reply");
    expect(codeOnly(endpointError(503, "m"))).toBe("ENDPOINT_ERROR");
  });

  it("assertNever throws if a bad value gets in at run time anyway", () => {
    expect(() => assertNever({ code: "MYSTERY" } as never)).toThrow(/unhandled agent error/);
  });

  it("a tool result is OK or one of the four errors", () => {
    const ok: AgentToolResult = { code: "OK", content: { orderId: "o-1" } };
    const bad: AgentToolResult = toolUnavailable("t", "island_mode");
    expect(isAgentError(ok)).toBe(false);
    expect(isAgentError(bad)).toBe(true);
    expectTypeOf<Exclude<AgentToolResult, { code: "OK" }>>().toEqualTypeOf<AgentError>();
  });
});
