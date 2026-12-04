/**
 * Agent activity log with the opt-in guard: TASK-BYO-050.
 *
 * Telemetry is off unless the Hub owner turned it on (`agent_config.telemetry_enabled`). When off,
 * `append` writes nothing. When on, one encrypted row per tool call goes to the Hub-local
 * `activity_log` table (hub-tenancy owns the table and the encryption).
 *
 * Fits both ends:
 *   - the gateway:  createAgentGateway({ isTelemetryEnabled: log.isEnabled, activityLog: log, ... })
 *   - the registry: createAgentRegistry({ activityLog: log, ... })  (deregister purges)
 *
 * A row has tool name, outcome, duration and time only. No arguments, result, prompt, token count,
 * model name or cost: the hub-tenancy payload schema is strict and refuses any other field.
 */
import { getAgentConfig, type ActivityLogStore } from "@sapps/hub-tenancy";
import type { HubDb } from "@sapps/hub-tenancy/db";
import type { ActivityEntry } from "../gateway.js";

export type ActivityLog = {
  /** True only when the Hub has an agent config with telemetry turned on. */
  isEnabled(hubId: string): boolean;
  /** Writes one row when telemetry is on; otherwise does nothing. Returns whether a row was written. */
  append(entry: ActivityEntry): boolean;
  /** Removes every row of the Hub (agent deregistered). */
  purge(hubId: string): number;
};

export function createActivityLog(deps: { db: HubDb; store: ActivityLogStore }): ActivityLog {
  const { db, store } = deps;

  const isEnabled = (hubId: string): boolean => getAgentConfig(db, hubId)?.telemetryEnabled === true;

  return {
    isEnabled,

    append(entry) {
      if (!isEnabled(entry.hubId)) return false;
      store.append(
        entry.hubId,
        { toolName: entry.toolName, status: entry.status, durationMs: Math.max(0, Math.round(entry.durationMs)) },
        Math.round(entry.timestamp)
      );
      return true;
    },

    purge: (hubId) => store.purge(hubId),
  };
}
