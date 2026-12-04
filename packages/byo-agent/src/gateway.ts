/**
 * Agent gateway: TASK-BYO-032.
 *
 *   init(hubId, vertical, networkMode)        → AgentSession
 *   handleToolCall(session, { toolName, params }) → { code: "OK", content } | typed error
 *
 * handleToolCall runs these steps in order and stops at the first failure:
 *   1. permission   the tool is allowed for the session's vertical   → TOOL_UNAVAILABLE not_permitted
 *   2. online guard the tool needs the network and the Hub is island  → TOOL_UNAVAILABLE island_mode
 *   3. validate     zod check of the arguments                        → VALIDATION_ERROR
 *   4. dispatch     the domain API handler                            → DOMAIN_ERROR
 *   5. projection   private fields stripped from the result
 *   6. activity log one row, only when telemetry is on for the Hub
 *
 * A session is fixed to the network mode it was made with. When the Hub goes island or comes back
 * online, call init again: the tool list the agent sees changes with it.
 *
 * Only sessions made by this gateway are accepted; a hand-built object is treated as not permitted.
 *
 * Telemetry is off unless `isTelemetryEnabled(hubId)` says true and an `activityLog` is given.
 * A log row has the tool name, outcome, duration and time only: no arguments, no result, no
 * prompt, no token or model figures. A failing log write never fails the tool call.
 */
import { VerticalSchema, type Vertical } from "@sapps/shared-schemas";
import { TOOL_MANIFEST } from "./tools/catalogue.js";
import { toolsForVertical, toolToJsonSchema, type AgentTool, type AgentToolResult } from "./tools/manifest.js";
import { createToolDispatcher, type DomainApi, type ToolDispatcher } from "./routing/dispatcher.js";
import { toolUnavailable, type AgentError } from "./routing/errors.js";
import { stripPrivateFields } from "./routing/projection.js";

export type NetworkMode = "online" | "island";

export type AgentSession = {
  readonly hubId: string;
  readonly vertical: Vertical;
  readonly networkMode: NetworkMode;
  /** OpenAI-compatible function definitions the agent may call now. */
  readonly tools: ReadonlyArray<Record<string, unknown>>;
};

export type ActivityStatus = "success" | "validation-error" | "domain-error" | "unavailable";

export type ActivityEntry = {
  hubId: string;
  /** A manifest tool name, or "unknown" when the agent named a tool that does not exist. */
  toolName: string;
  status: ActivityStatus;
  durationMs: number;
  timestamp: number;
};

export type AgentGatewayConfig = {
  domainApi: DomainApi;
  manifest?: readonly AgentTool[];
  /** Per-Hub opt-in. Default: off for every Hub. */
  isTelemetryEnabled?: (hubId: string) => boolean;
  /** Where rows go when telemetry is on (BYO-050 supplies the encrypted table). */
  activityLog?: { append(entry: ActivityEntry): unknown };
  /** Milliseconds; replace in tests. */
  now?: () => number;
};

export type AgentGateway = {
  init(hubId: string, vertical: Vertical, networkMode: NetworkMode): AgentSession;
  handleToolCall(session: AgentSession, call: { toolName: string; params: unknown }): Promise<AgentToolResult>;
};

const STATUS_OF: Record<AgentError["code"] | "OK", ActivityStatus> = {
  OK: "success",
  VALIDATION_ERROR: "validation-error",
  DOMAIN_ERROR: "domain-error",
  TOOL_UNAVAILABLE: "unavailable",
  ENDPOINT_ERROR: "domain-error", // not produced by a tool call; listed so every code maps
};

export function createAgentGateway(config: AgentGatewayConfig): AgentGateway {
  const manifest = config.manifest ?? TOOL_MANIFEST;
  const dispatcher: ToolDispatcher = createToolDispatcher(config.domainApi, manifest);
  const toolsByName = new Map(manifest.map((t) => [t.name, t]));
  const now = config.now ?? (() => Date.now());
  const issued = new WeakSet<AgentSession>();

  function log(hubId: string, toolName: string, result: AgentToolResult, startedAt: number): void {
    if (!config.activityLog) return;
    let enabled = false;
    try {
      enabled = config.isTelemetryEnabled?.(hubId) === true;
    } catch {
      enabled = false;
    }
    if (!enabled) return;
    const finishedAt = now();
    try {
      config.activityLog.append({
        hubId,
        toolName: toolsByName.has(toolName) ? toolName : "unknown",
        status: STATUS_OF[result.code],
        durationMs: Math.max(0, finishedAt - startedAt),
        timestamp: finishedAt,
      });
    } catch {
      /* the log is for the Hub owner; a failed write must not change what the agent gets */
    }
  }

  return {
    init(hubId, vertical, networkMode) {
      if (typeof hubId !== "string" || hubId === "") throw new Error("hubId is required");
      const v = VerticalSchema.parse(vertical);
      if (networkMode !== "online" && networkMode !== "island") throw new Error(`unknown network mode: ${String(networkMode)}`);
      const tools = toolsForVertical(manifest, v, networkMode === "online").map((t) => Object.freeze(toolToJsonSchema(t)));
      const session: AgentSession = Object.freeze({ hubId, vertical: v, networkMode, tools: Object.freeze(tools) });
      issued.add(session);
      return session;
    },

    async handleToolCall(session, call) {
      const startedAt = now();
      const toolName = call.toolName;
      const finish = (result: AgentToolResult): AgentToolResult => {
        if (issued.has(session)) log(session.hubId, toolName, result, startedAt);
        return result;
      };

      // 1. Permission: known tool, allowed for this vertical, session made here.
      const tool = typeof toolName === "string" ? toolsByName.get(toolName) : undefined;
      if (!issued.has(session) || !tool || !tool.allowedVerticals.includes(session.vertical)) {
        return finish(toolUnavailable(String(toolName), "not_permitted"));
      }

      // 2. Online guard.
      if (tool.requiresOnline && session.networkMode === "island") {
        return finish(toolUnavailable(tool.name, "island_mode"));
      }

      // 3 + 4. dispatch validates first and returns VALIDATION_ERROR without calling the handler.
      const result = await dispatcher.dispatch(tool.name, call.params);
      if (result.code !== "OK") return finish(result);

      // 5. Projection.
      return finish({ code: "OK", content: stripPrivateFields(result.content, { allow: tool.resultAllows ?? [] }) });
    },
  };
}
