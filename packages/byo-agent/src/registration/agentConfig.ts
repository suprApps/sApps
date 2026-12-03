/**
 * Agent registration lifecycle: TASK-BYO-011.
 *
 *   register(hubId, { endpointUrl, plaintextKey })  probe, then encrypt the key and store the config
 *   update(hubId, change)                            probe the new settings; the old ones stay until it passes
 *   deregister(hubId)                                delete config, key and activity log
 *   getStatus(hubId)                                 'registered' | 'validation-failed' | 'unregistered'
 *
 * Rules:
 *  - Nothing is kept until the probe passes. A failed first registration records `validation-failed` with no key.
 *    A failed update or re-registration leaves the working config exactly as it was.
 *  - The key is stored only encrypted (hub-tenancy secret store). The config row holds a reference to it.
 *  - Errors are the plain typed objects from routing/errors.ts; nothing is thrown for a bad endpoint or key.
 *  - The endpoint URL and the key never appear in what these functions return, except `getCredentials`,
 *    which exists only to make the call to the agent.
 *  - This layer writes no SQL: all storage goes through hub-tenancy's agent functions.
 *
 * JavaScript strings cannot be wiped from memory. The plaintext key is not kept in any variable after the
 * call and is never logged, but its bytes can stay in memory until the runtime reuses it.
 */
import {
  getAgentConfig, saveAgentConfig, deleteAgentConfig, type AgentConfig, type SecretStore,
} from "@sapps/hub-tenancy";
import type { HubDb } from "@sapps/hub-tenancy/db";
import { probeEndpoint, type ProbeOptions } from "./validation.js";
import { endpointError, type AgentEndpointError } from "../routing/errors.js";

export type AgentStatus = "registered" | "validation-failed" | "unregistered";

export type RegistryDeps = {
  db: HubDb;
  secrets: SecretStore;
  /** Purges the Hub's agent activity log (BYO-050). Called on deregister. */
  activityLog?: { purge(hubId: string): number };
  /** Replace the endpoint probe (tests). */
  probe?: typeof probeEndpoint;
  probeOptions?: ProbeOptions;
  now?: () => Date;
};

/** What callers may see about a registration: no URL, no key, no key reference. */
export type AgentRegistrationView = {
  status: AgentStatus;
  telemetryEnabled: boolean;
  registeredAt: string | null;
  updatedAt: string | null;
};

export type RegistrationResult = { code: "OK"; registration: AgentRegistrationView } | AgentEndpointError;

export type AgentRegistry = {
  register(hubId: string, input: { endpointUrl: string; plaintextKey: string; telemetryEnabled?: boolean }): Promise<RegistrationResult>;
  update(hubId: string, change: { endpointUrl?: string; plaintextKey?: string; telemetryEnabled?: boolean }): Promise<RegistrationResult>;
  deregister(hubId: string): { removed: boolean; activityRowsPurged: number };
  getStatus(hubId: string): AgentStatus;
  view(hubId: string): AgentRegistrationView;
  /** The endpoint and key, for the one call to the agent. Null unless registered. Never store or log the result. */
  getCredentials(hubId: string): { endpointUrl: string; key: string } | null;
};

const viewOf = (c: AgentConfig | null): AgentRegistrationView =>
  c
    ? { status: c.status, telemetryEnabled: c.telemetryEnabled, registeredAt: c.registeredAt, updatedAt: c.updatedAt }
    : { status: "unregistered", telemetryEnabled: false, registeredAt: null, updatedAt: null };

export function createAgentRegistry(deps: RegistryDeps): AgentRegistry {
  const { db, secrets } = deps;
  const probe = deps.probe ?? probeEndpoint;
  const now = deps.now ?? (() => new Date());

  /** Probe, then (only on success) store the new key and config in one transaction and drop the old key. */
  async function apply(
    hubId: string,
    endpointUrl: string,
    plaintextKey: string,
    telemetryEnabled: boolean,
    current: AgentConfig | null
  ): Promise<RegistrationResult> {
    const checked = await probe(endpointUrl, plaintextKey, deps.probeOptions);
    const at = now().toISOString();

    if (checked !== "ok") {
      // A working config is never replaced by a failed attempt. Only "nothing working yet" is recorded.
      if (current?.status !== "registered") {
        try {
          saveAgentConfig(db, { hubId, endpointUrl, keyRef: null, telemetryEnabled, status: "validation-failed", registeredAt: null, updatedAt: at });
        } catch {
          /* e.g. not an https URL: there is nothing worth recording */
        }
      }
      return checked;
    }

    let saved: AgentConfig;
    try {
      saved = db.transaction(() => {
        const keyRef = secrets.put(hubId, plaintextKey, new Date(at));
        const next = saveAgentConfig(db, { hubId, endpointUrl, keyRef, telemetryEnabled, status: "registered", registeredAt: at, updatedAt: at });
        if (current?.keyRef && current.keyRef !== keyRef) secrets.remove(current.keyRef);
        return next;
      });
    } catch {
      return endpointError(null, "the agent settings could not be saved");
    }
    return { code: "OK", registration: viewOf(saved) };
  }

  return {
    async register(hubId, input) {
      const current = getAgentConfig(db, hubId);
      return apply(hubId, input.endpointUrl, input.plaintextKey, input.telemetryEnabled ?? current?.telemetryEnabled ?? false, current);
    },

    async update(hubId, change) {
      const current = getAgentConfig(db, hubId);
      if (current?.status !== "registered" || !current.keyRef) {
        return endpointError(null, "no agent is registered for this Hub");
      }
      const telemetryEnabled = change.telemetryEnabled ?? current.telemetryEnabled;

      // Only telemetry changed: nothing to probe.
      if (change.endpointUrl === undefined && change.plaintextKey === undefined) {
        const saved = saveAgentConfig(db, { ...current, telemetryEnabled, updatedAt: now().toISOString() });
        return { code: "OK", registration: viewOf(saved) };
      }

      let key = change.plaintextKey;
      if (key === undefined) {
        try {
          key = secrets.reveal(hubId, current.keyRef);
        } catch {
          return endpointError(null, "the stored API key could not be read; register again with the key");
        }
      }
      return apply(hubId, change.endpointUrl ?? current.endpointUrl, key, telemetryEnabled, current);
    },

    deregister(hubId) {
      const result = db.transaction(() => {
        const removed = deleteAgentConfig(db, hubId);
        secrets.removeAllFor(hubId);
        return removed;
      });
      const activityRowsPurged = deps.activityLog?.purge(hubId) ?? 0;
      return { removed: result, activityRowsPurged };
    },

    getStatus: (hubId) => viewOf(getAgentConfig(db, hubId)).status,

    view: (hubId) => viewOf(getAgentConfig(db, hubId)),

    getCredentials(hubId) {
      const c = getAgentConfig(db, hubId);
      if (c?.status !== "registered" || !c.keyRef) return null;
      try {
        return { endpointUrl: c.endpointUrl, key: secrets.reveal(hubId, c.keyRef) };
      } catch {
        return null;
      }
    },
  };
}
