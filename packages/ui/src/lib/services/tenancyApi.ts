// Tenancy API (UI side): TASK-UI-004 / UI-011.
// The UI never reads hub.db. The Hub that serves the app plugs in a TenancyPort; until then the
// shell shows "not connected". Whatever the port returns is checked with a strict schema.
import { z } from "zod";
import { HubStatusSchema, VerticalSchema } from "@sapps/shared-schemas";

export const HubSnapshotSchema = z.strictObject({
  name: z.string().min(1).max(200),
  vertical: VerticalSchema,
  status: HubStatusSchema,
  /** The Hub's live network mode, when the Hub reports it. */
  networkMode: z.enum(["online", "island"]).optional(),
});
export type HubSnapshot = z.infer<typeof HubSnapshotSchema>;

export type TenancyPort = { getHubSnapshot(): Promise<unknown> };

let port: TenancyPort | null = null;

export function setTenancyPort(p: TenancyPort | null): void {
  port = p;
}

/** The Hub's name, vertical and status, or null when no Hub is connected or the answer is not valid. */
export async function loadHubSnapshot(): Promise<HubSnapshot | null> {
  if (!port) return null;
  try {
    const parsed = HubSnapshotSchema.safeParse(await port.getHubSnapshot());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
