/**
 * BYO-Agent configuration storage: TASK-TEN-021. Hub-local only.
 *
 * Hard rules:
 *  - `keyRef` is a reference into the encrypted secret store (secrets.ts), never the key itself.
 *  - Nothing here is ever written to billing events, B2B messages or the DHT record.
 *  - Telemetry (the activity log) is off by default.
 *
 * These functions only read and write rows. Probing the endpoint and deciding what to keep is the
 * BYO-Agent layer's job (byo-agent registration/agentConfig.ts).
 */
import { z } from "zod";
import { eq } from "drizzle-orm";
import type { HubDb } from "../db/client.js";
import { agentConfig } from "../db/schema.js";

export const AGENT_STATUSES = ["registered", "validation-failed"] as const;

export const AgentConfigSchema = z.strictObject({
  hubId: z.string().min(1),
  /** HTTPS endpoint of the Hub operator's agent. */
  endpointUrl: z.url({ protocol: /^https$/ }),
  /** Reference into the secret store. Null when the last registration attempt failed and no key was kept. */
  keyRef: z.string().min(1).nullable(),
  /** Telemetry opt-in. Default off: nothing is written to the activity log. */
  telemetryEnabled: z.boolean(),
  status: z.enum(AGENT_STATUSES),
  registeredAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime(),
}).refine((c) => (c.status === "registered") === (c.keyRef !== null), { message: "a registered agent has a key reference; a failed one has none" });
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

/** The Hub's agent config, or null when no agent was ever registered (or it was deregistered). */
export function getAgentConfig(db: HubDb, hubId: string): AgentConfig | null {
  const row = db.select().from(agentConfig).where(eq(agentConfig.hubId, hubId)).get();
  return row ? AgentConfigSchema.parse(row) : null;
}

/** Insert or replace the Hub's agent config row. The input is checked first. */
export function saveAgentConfig(db: HubDb, config: AgentConfig): AgentConfig {
  const c = AgentConfigSchema.parse(config);
  db.insert(agentConfig).values(c)
    .onConflictDoUpdate({
      target: agentConfig.hubId,
      set: { endpointUrl: c.endpointUrl, keyRef: c.keyRef, telemetryEnabled: c.telemetryEnabled, status: c.status, registeredAt: c.registeredAt, updatedAt: c.updatedAt },
    })
    .run();
  return c;
}

/** Remove the Hub's agent config row. Returns true when there was one. */
export function deleteAgentConfig(db: HubDb, hubId: string): boolean {
  return db.delete(agentConfig).where(eq(agentConfig.hubId, hubId)).run().changes > 0;
}
