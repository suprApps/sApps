import { z } from "zod";
import { VerticalSchema, ErpModuleSchema } from "./verticals.js";

/** Public Hub Metadata — stored on DHT / Seednode registry. Never contains private data. */
export const PublicHubMetadataSchema = z.object({
  hubId: z.string().uuid(),
  did: z.string().startsWith("did:"),
  vertical: VerticalSchema,
  name: z.string().min(1).max(100),
  publicEndpoints: z.array(z.string().url()),
  capabilities: z.array(ErpModuleSchema),
  status: z.enum(["active", "suspended"]),
});
export type PublicHubMetadata = z.infer<typeof PublicHubMetadataSchema>;

/** Hub lifecycle states. */
export const HubStatusSchema = z.enum(["draft", "active", "suspended", "terminated"]);
export type HubStatus = z.infer<typeof HubStatusSchema>;

/** Valid lifecycle transitions. */
export const VALID_TRANSITIONS: Record<HubStatus, HubStatus[]> = {
  draft:      ["active"],
  active:     ["suspended", "terminated"],
  suspended:  ["active", "terminated"],
  terminated: [],
};
