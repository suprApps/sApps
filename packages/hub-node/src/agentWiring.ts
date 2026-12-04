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
  activityLogKeyFromSigner, createActivityLogStore, createSecretStore, secretKeyFromSigner,
  type ActivityRecord, type HubSigner,
} from "@sapps/hub-tenancy";
import type { HubDb } from "@sapps/hub-tenancy/db";
import type { Vertical } from "@sapps/shared-schemas";
import {
  createActivityLog, createAgentClient, createAgentGateway, createAgentRegistry,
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
  /** Send a chat request to the Hub owner's agent. */
  send(session: AgentSession, messages: readonly AgentMessage[]): Promise<AgentResponse | AgentEndpointError>;
  /** The Hub owner's view of the activity log (decrypted). Empty while telemetry is off. */
  activity(): ActivityRecord[];
};

export function createHubAgent(deps: {
  config: HubAgentConfig;
  domainApi: DomainApi;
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

  return {
    register: (input) => registry.register(hubId, input),
    update: (change) => registry.update(hubId, change),
    deregister: () => registry.deregister(hubId),
    view: () => registry.view(hubId),
    session: () => gateway.init(hubId, deps.vertical, deps.networkMode()),
    handleToolCall: (session, call) => gateway.handleToolCall(session, call),
    send: (session, messages) => client.send(session, messages),
    activity: () => store.list(hubId),
  };
}
