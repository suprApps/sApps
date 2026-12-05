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

/** A port rejects with an error that has `code` (the Hub's error code) for a refused request. */
export type TenancyPort = {
  getHubSnapshot(): Promise<unknown>;
  getOnboarding?(): Promise<unknown>;
  buySeatBlock?(): Promise<unknown>;
  activate?(): Promise<unknown>;
};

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

// ── Onboarding (TASK-UI-013) ─────────────────────────────────────────────────

export const OnboardingSchema = z.strictObject({
  status: HubStatusSchema,
  vertical: VerticalSchema,
  seatBlocksPurchased: z.number().int().nonnegative(),
  purchasePending: z.boolean(),
  seednodeConfigured: z.boolean(),
  seatsPerBlock: z.number().int().positive(),
  blockPriceZAR: z.number().nonnegative(),
});
export type Onboarding = z.infer<typeof OnboardingSchema>;

/** Why an onboarding step failed: the Hub's code, or "not-connected" / "failed". */
export type OnboardingResult<T> = { ok: true; data: T } | { ok: false; code: string };

async function run<T>(call: ((p: TenancyPort) => Promise<unknown>) | null, schema: z.ZodType<T>): Promise<OnboardingResult<T>> {
  if (!port || !call) return { ok: false, code: "not-connected" };
  try {
    const parsed = schema.safeParse(await call(port));
    return parsed.success ? { ok: true, data: parsed.data } : { ok: false, code: "failed" };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return { ok: false, code: typeof code === "string" ? code : "failed" };
  }
}

export const getOnboarding = () => run(port?.getOnboarding ? (p) => p.getOnboarding!() : null, OnboardingSchema);
/** Waits for the Seednode's ACK; seats unlock only then. */
export const buySeatBlock = () =>
  run(port?.buySeatBlock ? (p) => p.buySeatBlock!() : null, z.strictObject({ seatBlocksPurchased: z.number().int().positive() }));
export const activateHub = () => run(port?.activate ? (p) => p.activate!() : null, z.strictObject({ status: z.literal("active") }));
