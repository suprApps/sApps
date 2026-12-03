// Hub seat roster — TASK-TEN-011
// Salvage/adapt: daup-duidelik PlaceMember + daup-mcp-servers PlacesModule roster patterns
// Key changes:
//   - Identity by DID (not email/phone/peerId tuple)
//   - Write-once owner bootstrap (first redeemer becomes owner)
//   - Consumers are a separate type; never counted in active_seat_count

import { z } from "zod";

export const HUB_ROLES = ["owner", "admin", "staff"] as const;
export const HubRoleSchema = z.enum(HUB_ROLES);
export type HubRole = z.infer<typeof HubRoleSchema>;

export const HubUserSchema = z.object({
  did: z.string().startsWith("did:"),
  name: z.string().min(1).max(100),
  role: HubRoleSchema,
  status: z.enum(["active", "deactivated"]),
  addedAt: z.string().datetime(),
  deactivatedAt: z.string().datetime().nullable(),
  /** Bootstrap = true for the first redeemer who becomes owner. */
  bootstrap: z.boolean().default(false),
});
export type HubUser = z.infer<typeof HubUserSchema>;

/** Returns active seat count — consumers excluded, deactivated users excluded.
 *  Deactivated users free their seat at the NEXT billing cycle boundary. */
export function activeHubUserCount(users: HubUser[]): number {
  return users.filter((u) => u.status === "active").length;
}
