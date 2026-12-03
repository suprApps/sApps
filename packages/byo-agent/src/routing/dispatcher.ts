/**
 * Tool call dispatcher: TASK-BYO-031.
 *
 *   validate(toolName, params)  → "ok" | ToolCallValidationError
 *   dispatch(toolName, params)  → { code: "OK", content } | ToolCallValidationError | ToolCallDomainError
 *
 * The dispatcher only checks arguments and calls the domain API. Permission and island-mode checks,
 * projection of the result and the activity log belong to the gateway (BYO-032).
 *
 * Rules:
 * - No database access here. Handlers are domain API functions handed in by the Hub.
 * - `dispatch` parses the arguments again and passes the parsed value, so a handler never sees
 *   unvalidated input or unknown keys (zod objects drop them).
 * - Tool names are looked up in a Map and handlers with an own-property check, so names such as
 *   "__proto__" or "constructor" never reach anything.
 * - A thrown domain error becomes a ToolCallDomainError with the error's name and a cleaned message:
 *   one line, no stack, no file paths, at most 200 characters. Any other throw (a TypeError, a
 *   SQLite error, a non-Error value) becomes a generic "InternalError", because its message may hold
 *   internal details.
 */
import type { z } from "zod";
import { TOOL_MANIFEST, type ToolName, type ToolParams } from "../tools/catalogue.js";
import type { AgentTool, AgentToolResult } from "../tools/manifest.js";
import {
  domainError,
  validationError,
  type ToolCallDomainError,
  type ToolCallValidationError,
} from "./errors.js";

/** One handler per manifest tool. A handler may be sync or async and returns the raw domain result. */
export type DomainApi = { [N in ToolName]: (params: ToolParams<N>) => unknown };

export type ToolDispatcher = {
  validate(toolName: string, params: unknown): "ok" | ToolCallValidationError;
  dispatch(toolName: string, params: unknown): Promise<AgentToolResult>;
};

/** Error names that come from the runtime or drivers, not from domain rules. Their messages are not passed on. */
const NON_DOMAIN_ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "EvalError",
  "URIError",
  "AggregateError",
  "SqliteError",
  "AbortError",
  "TimeoutError",
]);

const MAX_MESSAGE = 200;
const INTERNAL: Pick<ToolCallDomainError, "errorCode" | "message"> = {
  errorCode: "InternalError",
  message: "the operation failed",
};

/** First line only, file paths replaced, length capped. */
export function cleanDomainMessage(message: string): string {
  const firstLine = message.split(/\r?\n/, 1)[0] ?? "";
  const noPaths = firstLine
    .replace(/file:\/\/\S+/gi, "[path]")
    .replace(/[A-Za-z]:\\\S+/g, "[path]")
    .replace(/(?<![\w.])\/(?:[\w.@-]+\/)+[\w.@-]*/g, "[path]")
    .trim();
  return noPaths.length > MAX_MESSAGE ? `${noPaths.slice(0, MAX_MESSAGE - 1)}…` : noPaths;
}

/** Turns anything a handler threw into the agent-safe pair (errorCode, message). */
export function describeThrown(thrown: unknown): Pick<ToolCallDomainError, "errorCode" | "message"> {
  if (!(thrown instanceof Error)) return INTERNAL;
  const name = thrown.name;
  if (!/^[A-Z][A-Za-z0-9]{1,63}$/.test(name) || NON_DOMAIN_ERROR_NAMES.has(name)) return INTERNAL;
  const message = cleanDomainMessage(thrown.message);
  return { errorCode: name, message: message === "" ? name : message };
}

const unknownTool = (toolName: string): ToolCallValidationError =>
  validationError(toolName, [
    { code: "custom", path: ["toolName"], message: "unknown tool", input: toolName } as z.core.$ZodIssue,
  ]);

export function createToolDispatcher(
  domainApi: DomainApi,
  manifest: readonly AgentTool[] = TOOL_MANIFEST
): ToolDispatcher {
  const tools = new Map<string, AgentTool>();
  for (const tool of manifest) {
    if (tools.has(tool.name)) throw new Error(`duplicate tool in manifest: ${tool.name}`);
    if (!Object.hasOwn(domainApi, tool.name) || typeof (domainApi as Record<string, unknown>)[tool.name] !== "function") {
      throw new Error(`no domain handler for tool: ${tool.name}`);
    }
    tools.set(tool.name, tool);
  }
  const handlers = domainApi as unknown as Record<string, (params: unknown) => unknown>;

  function parse(toolName: string, params: unknown):
    | { ok: true; data: unknown }
    | { ok: false; error: ToolCallValidationError } {
    const tool = tools.get(toolName);
    if (!tool) return { ok: false, error: unknownTool(toolName) };
    const result = tool.parameters.safeParse(params);
    return result.success
      ? { ok: true, data: result.data }
      : { ok: false, error: validationError(toolName, result.error.issues) };
  }

  return {
    validate(toolName, params) {
      const parsed = parse(toolName, params);
      return parsed.ok ? "ok" : parsed.error;
    },

    async dispatch(toolName, params) {
      const parsed = parse(toolName, params);
      if (!parsed.ok) return parsed.error;
      const handler = handlers[toolName]!;
      try {
        const content = await handler(parsed.data);
        return { code: "OK", content };
      } catch (thrown) {
        const { errorCode, message } = describeThrown(thrown);
        return domainError(toolName, errorCode, message);
      }
    },
  };
}
