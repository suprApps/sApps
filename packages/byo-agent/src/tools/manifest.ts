// VerticalToolManifest — TASK-BYO-002
// Base interface adapted from daup-mcp-servers McpModule pattern.
// Every agent tool is declared here; the agent receives only tools its vertical permits.

import { z } from "zod";
import type { Vertical } from "@sapps/shared-schemas";

export type AgentTool = {
  name: string;
  description: string;
  /** Zod schema doubles as JSON Schema for OpenAI-compatible tool calling. */
  parameters: z.ZodObject<z.ZodRawShape>;
  allowedVerticals: Vertical[];
  /** When true, tool is disabled in island mode (offline). Returns AgentToolUnavailable. */
  requiresOnline: boolean;
};

export type AgentToolResult =
  | { type: "success"; content: unknown }
  | { type: "AgentToolUnavailable"; tool: string; reason: "island_mode" };

/** Filter the manifest to only the tools permitted for the given vertical. */
export function toolsForVertical(
  manifest: AgentTool[],
  vertical: Vertical,
  isOnline: boolean
): AgentTool[] {
  return manifest.filter(
    (tool) =>
      tool.allowedVerticals.includes(vertical) &&
      (isOnline || !tool.requiresOnline)
  );
}

/** Returns the OpenAI-compatible JSON Schema for a tool's parameters. */
import { zodToJsonSchema } from "zod-to-json-schema";
export function toolToJsonSchema(tool: AgentTool): Record<string, unknown> {
  return {
    name: tool.name,
    description: tool.description,
    parameters: zodToJsonSchema(tool.parameters),
  };
}
