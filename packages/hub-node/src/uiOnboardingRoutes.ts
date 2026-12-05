/**
 * Onboarding routes for the Hub's UI (TASK-UI-013), mounted by uiServer.ts behind its token check.
 *
 *   GET  /api/onboarding             → { status, vertical, seatBlocksPurchased, purchasePending, seednodeConfigured, seatsPerBlock, blockPriceZAR }
 *   POST /api/onboarding/seat-block  → { seatBlocksPurchased }   waits for the Seednode ACK (hub-tenancy purchaseSeatBlock)
 *   POST /api/onboarding/activate    → { status: "active" }      draft -> active (hub-tenancy activateHub)
 *
 * Only an owner or admin of this Hub may buy or activate (403 NOT_ALLOWED). Both writes are for a
 * `draft` Hub only (409 NOT_DRAFT). Seats unlock only on the Seednode's ACK: with no `seatAck` in the
 * Hub config the purchase is refused (409 NO_SEEDNODE); no ACK in time is 504 ACK_TIMEOUT, a refusal
 * 502 ACK_REJECTED, and in both cases no seats are added. One purchase at a time (409 PURCHASE_IN_PROGRESS);
 * onboarding buys the first block only (409 ALREADY_HAS_SEATS). Activation without a block is
 * 409 SEAT_BLOCK_REQUIRED. The vertical is shown, not changed: it comes from the Hub config.
 */
import {
  activateHub, getActiveHubUser, getOnboardingState, monthlyChargeZAR, purchaseSeatBlock,
  InvalidLifecycleTransition, LifecycleConflict, SeatBlockRequired, SeatUnlockFailed,
  type SeednodeAckFn,
} from "@sapps/hub-tenancy";
import type { HubDb } from "@sapps/hub-tenancy/db";
import { RouteError } from "./uiRouteKit.js";

export type OnboardingRouteDeps = {
  tenancyDb: HubDb;
  /** The Hub's id in the tenancy record. */
  hubId: string;
  /** Who uses the UI. */
  userDid: string;
  seatAck: SeednodeAckFn | null;
  /** For tests; default the purchase's own (10 s). */
  ackTimeoutMs?: number;
};

const SEATS_PER_BLOCK = 5;

/** Answer a /api/onboarding request, or return null when the path is not one of these routes. */
export async function onboardingRoute(deps: OnboardingRouteDeps, method: string, url: URL): Promise<unknown | null> {
  const path = url.pathname;
  if (path !== "/api/onboarding" && !path.startsWith("/api/onboarding/")) return null;
  if (url.search !== "") throw new RouteError(400, "BAD_QUERY");
  const state = getOnboardingState(deps.tenancyDb, deps.hubId);
  if (!state) throw new RouteError(404, "HUB_NOT_PROVISIONED");

  if (path === "/api/onboarding") {
    if (method !== "GET") throw new RouteError(405, "METHOD_NOT_ALLOWED");
    return {
      ...state, seednodeConfigured: deps.seatAck !== null,
      seatsPerBlock: SEATS_PER_BLOCK, blockPriceZAR: monthlyChargeZAR(SEATS_PER_BLOCK),
    };
  }

  const write = path === "/api/onboarding/seat-block" ? "seat-block" : path === "/api/onboarding/activate" ? "activate" : null;
  if (!write) throw new RouteError(404, "NOT_FOUND");
  if (method !== "POST") throw new RouteError(405, "METHOD_NOT_ALLOWED");
  const role = getActiveHubUser(deps.tenancyDb, deps.hubId, deps.userDid)?.role;
  if (role !== "owner" && role !== "admin") throw new RouteError(403, "NOT_ALLOWED");
  if (state.status !== "draft") throw new RouteError(409, "NOT_DRAFT");

  if (write === "seat-block") {
    if (state.seatBlocksPurchased > 0) throw new RouteError(409, "ALREADY_HAS_SEATS");
    if (state.purchasePending) throw new RouteError(409, "PURCHASE_IN_PROGRESS");
    if (!deps.seatAck) throw new RouteError(409, "NO_SEEDNODE");
    try {
      const event = await purchaseSeatBlock(deps.tenancyDb, deps.hubId, {
        requestAck: deps.seatAck,
        ...(deps.ackTimeoutMs !== undefined ? { timeoutMs: deps.ackTimeoutMs } : {}),
      });
      return { seatBlocksPurchased: event.seatBlocksPurchased };
    } catch (error) {
      if (error instanceof SeatUnlockFailed) throw new RouteError(error.reason === "timeout" ? 504 : 502, error.reason === "timeout" ? "ACK_TIMEOUT" : "ACK_REJECTED");
      throw error;
    }
  }

  try {
    const hub = activateHub(deps.tenancyDb, deps.hubId);
    return { status: hub.status };
  } catch (error) {
    if (error instanceof SeatBlockRequired) throw new RouteError(409, "SEAT_BLOCK_REQUIRED");
    if (error instanceof InvalidLifecycleTransition || error instanceof LifecycleConflict) throw new RouteError(409, "NOT_DRAFT");
    throw error;
  }
}
