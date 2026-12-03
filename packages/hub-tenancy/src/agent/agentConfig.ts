// BYO-Agent configuration — Hub-local, encrypted at rest
// TASK-TEN-030
// Salvage pattern: daup-mcp-servers PlatformPlaceRecord.aiKeySecretName convention
// Hard rule: keyRef stores the NAME of a Hub secret, never the raw key.
// The platform billing system has zero visibility into agent config.

import { z } from "zod";

export const AgentConfigSchema = z.object({
  /** HTTPS endpoint of the Hub operator's agent. */
  endpointUrl: z.string().url(),
  /**
   * Name of a Hub-local encrypted secret that holds the Bearer token.
   * NEVER the token itself. Resolved through the Hub key store at call time.
   * Modelled after daup-mcp-servers aiKeySecretName convention.
   */
  keyRef: z.string().min(1),
  /** Telemetry opt-in. Default off — zero rows written to activity log when false. */
  activityLogEnabled: z.boolean().default(false),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;
