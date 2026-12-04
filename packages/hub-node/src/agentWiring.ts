/**
 * BYO-Agent wiring for startHub: the registry (BYO-011), gateway (BYO-032), activity log (BYO-050)
 * and HTTPS client (BYO-040), built on this Hub's key and tenancy database.
 *
 * - The secret store and the activity log each get their own key, derived from the Hub key. The
 *   private key is never read.
 * - Everything is bound to one tenancy Hub id. Nothing on `HubAgent` hands out the API key: the
 *   client reads it for each call and drops it.
 * - Sessions follow the network: online or island at the moment `session()` is called.
 * - No timers or open handles: nothing to stop.
 */
import {
  activityLogKeyFromSigner, createActivityLogStore, createSecretStore, getActiveHubUser, secretKeyFromSigner,
  type ActivityRecord, type HubSigner,
} from "@sapps/hub-tenancy";
import type { HubDb } from "@sapps/hub-tenancy/db";
import type { Vertical } from "@sapps/shared-schemas";
import {
  assembleAgentContext, contextSystemMessage, createActivityLog, createAgentClient, createAgentGateway, createAgentRegistry,
  type AgentEndpointError, type AgentMessage, type AgentRegistrationView, type AgentResponse,
  type AgentSession, type AgentToolResult, type DomainApi, type NetworkMode,
  type ProbeOptions, type RegistrationResult,
} from "@sapps/byo-agent";

export type HubAgentConfig = {
  /** The Hub's id in the tenancy record (hubs.hub_id). */
  hubId: string;
  /** One handler per agent tool. Default: the erp-domain handler set (agentDomainApi.ts). */
  domainApi?: DomainApi;
  /** Endpoint probe settings (model name, time limit). */
  probeOptions?: ProbeOptions;
  /** Time limit for one chat call. Default 60 s. */
  clientTimeoutMs?: number;
  /** For tests: the fetch both the probe and the client use. */
  fetch?: typeof fetch;
};

export type HubAgent = {
  register(input: { endpointUrl: string; plaintextKey: string; telemetryEnabled?: boolean }): Promise<RegistrationResult>;
  update(change: { endpointUrl?: string; plaintextKey?: string; telemetryEnabled?: boolean }): Promise<RegistrationResult>;
  deregister(): { removed: boolean; activityRowsPurged: number };
  /** Status and telemetry flag only: no URL, key or key reference. */
  view(): AgentRegistrationView;
  /** A session for the current network mode. Make a new one when the mode changes. */
  session(): AgentSession;
  /** Run one tool call the agent asked for. */
  handleToolCall(session: AgentSession, call: { toolName: string; params: unknown }): Promise<AgentToolResult>;
  /**
   * Chat for one Hub user. The user must be an active roster member; their role comes from the
   * roster, not the caller. The first message is the Hub context (assembleAgentContext: Hub name and
   * vertical, inventory levels, the user's own orders), added here. Callers may not add system
   * messages. Throws AgentUserNotAllowed or TypeError; agent errors are returned.
   */
  chat(session: AgentSession, input: { userDid: string; messages: readonly AgentMessage[] }): Promise<AgentResponse | AgentEndpointError>;
  /**
   * One user turn with tools: `chat`, then run every tool call the agent asks for through the
   * gateway (permission, island guard, validation, private-field stripping), hand the results back,
   * and repeat until the agent answers without tool calls or `maxRounds` (default 4) is reached.
   * `toolResults` lists the successful tool results, already stripped, for the UI.
   */
  converse(session: AgentSession, input: { userDid: string; messages: readonly AgentMessage[]; maxRounds?: number }): Promise<ConverseResult>;
  /** Low-level: send messages exactly as given, with no Hub context. Prefer `chat`. */
  send(session: AgentSession, messages: readonly AgentMessage[]): Promise<AgentResponse | AgentEndpointError>;
  /** The Hub owner's view of the activity log (decrypted). Empty while telemetry is off. */
  activity(): ActivityRecord[];
};

export type ConverseResult =
  | { code: "OK"; content: string | null; toolResults: Array<{ toolName: string; content: unknown }>; stoppedEarly: boolean }
  | AgentEndpointError;

/** Longest tool result text handed back to the agent. */
const MAX_TOOL_RESULT_CHARS = 8_000;

/** The chat user is not an active member of this Hub's roster. */
export class AgentUserNotAllowed extends Error {
  constructor() {
    super("AgentUserNotAllowed: only an active user of this Hub can chat with its agent");
    this.name = "AgentUserNotAllowed";
  }
}

export function createHubAgent(deps: {
  config: HubAgentConfig;
  domainApi: DomainApi;
  /** Hub data for one user's chat; filtered again by assembleAgentContext. */
  hubState: (userDid: string) => Record<string, unknown>;
  vertical: Vertical;
  db: HubDb;
  signer: HubSigner;
  networkMode: () => NetworkMode;
}): HubAgent {
  const { config, db, signer } = deps;
  const hubId = config.hubId;

  const secrets = createSecretStore(db, secretKeyFromSigner(signer));
  const store = createActivityLogStore(db, activityLogKeyFromSigner(signer));
  const activityLog = createActivityLog({ db, store });
  const probeOptions: ProbeOptions = { ...config.probeOptions, ...(config.fetch ? { fetch: config.fetch } : {}) };
  const registry = createAgentRegistry({ db, secrets, activityLog, probeOptions });
  const gateway = createAgentGateway({ domainApi: deps.domainApi, isTelemetryEnabled: activityLog.isEnabled, activityLog });
  const client = createAgentClient({
    // The session's Hub id is checked, so a session for another Hub never gets this Hub's key.
    credentials: (sessionHubId) => (sessionHubId === hubId ? registry.getCredentials(hubId) : null),
    ...(config.clientTimeoutMs !== undefined ? { timeoutMs: config.clientTimeoutMs } : {}),
    ...(config.fetch ? { fetch: config.fetch } : {}),
  });

  const hubAgent: HubAgent = {
    register: (input) => registry.register(hubId, input),
    update: (change) => registry.update(hubId, change),
    deregister: () => registry.deregister(hubId),
    view: () => registry.view(hubId),
    session: () => gateway.init(hubId, deps.vertical, deps.networkMode()),
    handleToolCall: (session, call) => gateway.handleToolCall(session, call),
    async chat(session, { userDid, messages }) {
      const user = typeof userDid === "string" ? getActiveHubUser(db, hubId, userDid) : null;
      if (!user) throw new AgentUserNotAllowed();
      if (!Array.isArray(messages) || messages.some((m) => m?.role === "system")) {
        throw new TypeError("messages must be a list without system messages; the Hub adds its own");
      }
      const context = assembleAgentContext(deps.hubState(user.did), { userId: user.did, role: user.role }, null);
      return client.send(session, [contextSystemMessage(context), ...messages]);
    },
    async converse(session, { userDid, messages, maxRounds = 4 }) {
      const rounds = Math.min(Math.max(Math.trunc(maxRounds) || 1, 1), 8);
      const conversation: AgentMessage[] = [...messages];
      const toolResults: Array<{ toolName: string; content: unknown }> = [];
      for (let round = 0; round < rounds; round++) {
        const reply = await hubAgent.chat(session, { userDid, messages: conversation });
        if (reply.code !== "OK") return reply;
        if (reply.toolCalls.length === 0) return { code: "OK", content: reply.content, toolResults, stoppedEarly: false };
        conversation.push({
          role: "assistant",
          content: reply.content,
          tool_calls: reply.toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.params ?? null) } })),
        });
        for (const call of reply.toolCalls) {
          const result = await gateway.handleToolCall(session, { toolName: call.name, params: call.params });
          if (result.code === "OK") toolResults.push({ toolName: call.name, content: result.content });
          conversation.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result).slice(0, MAX_TOOL_RESULT_CHARS) });
        }
      }
      return { code: "OK", content: null, toolResults, stoppedEarly: true };
    },
    send: (session, messages) => client.send(session, messages),
    activity: () => store.list(hubId),
  };
  return hubAgent;
}
