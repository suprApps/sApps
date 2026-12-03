/**
 * Typed errors for the BYO-Agent layer: TASK-BYO-030.
 *
 * These are plain objects, returned from functions, never thrown. Each has a literal `code`, so a
 * `switch (result.code)` covers every case and TypeScript checks that nothing is missed.
 *
 * Plain data on purpose: an object can be sent back to the agent as a tool result, logged or tested
 * without any class, prototype or stack trace leaking along with it.
 *
 * What never goes in an error: the agent endpoint URL, any API key or key reference, and private Hub
 * data. Messages say what went wrong in general terms only.
 */
import type { z } from "zod";

export type AgentToolUnavailable = {
  readonly code: "TOOL_UNAVAILABLE";
  readonly toolName: string;
  /** island_mode: the tool needs the network and the Hub is offline. not_permitted: not allowed for this Hub's vertical. */
  readonly reason: "island_mode" | "not_permitted";
};

export type ToolCallValidationError = {
  readonly code: "VALIDATION_ERROR";
  readonly toolName: string;
  /** What was wrong with the arguments: path and message only. */
  readonly issues: ReadonlyArray<Pick<z.core.$ZodIssue, "code" | "path" | "message">>;
};

export type ToolCallDomainError = {
  readonly code: "DOMAIN_ERROR";
  readonly toolName: string;
  readonly message: string;
  /** A stable name for the domain failure, e.g. "InsufficientInventory". */
  readonly errorCode: string;
};

export type AgentEndpointError = {
  readonly code: "ENDPOINT_ERROR";
  /** HTTP status of the reply, or null when there was no reply (refused URL, network error, timeout). */
  readonly httpStatus: number | null;
  readonly message: string;
};

export type AgentError = AgentToolUnavailable | ToolCallValidationError | ToolCallDomainError | AgentEndpointError;
export type AgentErrorCode = AgentError["code"];

export const AGENT_ERROR_CODES = ["TOOL_UNAVAILABLE", "VALIDATION_ERROR", "DOMAIN_ERROR", "ENDPOINT_ERROR"] as const satisfies readonly AgentErrorCode[];

// ── Constructors: the only way these objects should be made ─────────────────

export const toolUnavailable = (toolName: string, reason: AgentToolUnavailable["reason"]): AgentToolUnavailable =>
  Object.freeze({ code: "TOOL_UNAVAILABLE", toolName, reason });

/** Keeps only code, path and message from each issue: input values (which may be private) are dropped. */
export const validationError = (toolName: string, issues: ReadonlyArray<z.core.$ZodIssue>): ToolCallValidationError =>
  Object.freeze({
    code: "VALIDATION_ERROR",
    toolName,
    issues: Object.freeze(issues.map((i) => Object.freeze({ code: i.code, path: [...i.path], message: i.message }))),
  });

export const domainError = (toolName: string, errorCode: string, message: string): ToolCallDomainError =>
  Object.freeze({ code: "DOMAIN_ERROR", toolName, errorCode, message });

export const endpointError = (httpStatus: number | null, message: string): AgentEndpointError =>
  Object.freeze({ code: "ENDPOINT_ERROR", httpStatus, message });

// ── Checks ───────────────────────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** True for any of the four error objects. A success value (anything else) is false. */
export function isAgentError(value: unknown): value is AgentError {
  return isObject(value) && (AGENT_ERROR_CODES as readonly unknown[]).includes(value["code"]);
}

export const isAgentEndpointError = (value: unknown): value is AgentEndpointError =>
  isAgentError(value) && value.code === "ENDPOINT_ERROR";

/** For code that must handle every case: the compiler fails if a new code is added and not handled. */
export function assertNever(value: never): never {
  throw new Error(`unhandled agent error: ${JSON.stringify(value)}`);
}
