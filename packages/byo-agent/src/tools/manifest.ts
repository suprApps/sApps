// VerticalToolManifest — TASK-BYO-002
// Base interface adapted from daup-mcp-servers McpModule pattern.
// Every agent tool is declared here; the agent receives only tools its vertical permits.

import { z } from "zod";
import type { Vertical } from "@sapps/shared-schemas";
import type { AgentError } from "../routing/errors.js";

export type AgentTool = {
  name: string;
  description: string;
  /** Zod schema doubles as JSON Schema for OpenAI-compatible tool calling. */
  parameters: z.ZodObject<z.ZodRawShape>;
  allowedVerticals: Vertical[];
  /** When true, tool is disabled in island mode (offline). Returns AgentToolUnavailable. */
  requiresOnline: boolean;
  /**
   * Private field groups this tool's result may keep. Default: none.
   * "cost" keeps cost fields only; margins, keys, secrets, contact details, roster and billing
   * are still removed. Set only where the Hub owner decided the tool needs it.
   */
  resultAllows?: readonly "cost"[];
};

/** What a tool call gives back: a success, or one of the typed errors in routing/errors.ts. */
export type AgentToolResult = { code: "OK"; content: unknown } | AgentError;

/** Filter the manifest to only the tools permitted for the given vertical. */
export function toolsForVertical(
  manifest: readonly AgentTool[],
  vertical: Vertical,
  isOnline: boolean
): AgentTool[] {
  return manifest.filter(
    (tool) =>
      tool.allowedVerticals.includes(vertical) &&
      (isOnline || !tool.requiresOnline)
  );
}

/** Returns the OpenAI-compatible function definition for a tool (JSON Schema parameters, no `$schema` key). */
export function toolToJsonSchema(tool: AgentTool): Record<string, unknown> {
  const { $schema: _omit, ...parameters } = z.toJSONSchema(tool.parameters, { target: "draft-7" });
  return { name: tool.name, description: tool.description, parameters };
}