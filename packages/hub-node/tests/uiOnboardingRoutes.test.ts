// TASK-UI-013 (Hub side): the /api/onboarding routes and the seat ACK they wait for.
import { describe, expect, it, vi } from "vitest";
import { createHubDb, runMigrations } from "@sapps/hub-tenancy/db";
import { hubUsers } from "@sapps/hub-tenancy/db";
import { bootstrapOwner, createHub, getHubStatus, getOnboardingState, type SeednodeAckFn } from "@sapps/hub-tenancy";
import { onboardingRoute } from "../src/uiOnboardingRoutes.js";
import { RouteError } from "../src/uiRouteKit.js";

const OWNER = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const STAFF = "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";

function setup() {
  const db = createHubDb(":memory:");
  runMigrations(db);
  const { hubId } = createHub(db, { name: "Green Farm", vertical: "Farm" }, { issueDid: () => ({ did: "did:key:z6MkHubGreenFarm" }) });
  bootstrapOwner(db, hubId, { did: OWNER, name: "Owner" });
  db.insert(hubUsers).values({ did: STAFF, hubId, name: "Staff", role: "staff", status: "active", addedAt: "2026-11-01T00:00:00.000Z", deactivatedAt: null }).run();
  return { db, hubId };
}
const ok: SeednodeAckFn = async () => {};
const call = (s: ReturnType<typeof setup>, path: string, method = "GET", opts: { seatAck?: SeednodeAckFn | null; user?: string; ackTimeoutMs?: number } = {}) =>
  onboardingRoute(
    { tenancyDb: s.db, hubId: s.hubId, userDid: opts.user ?? OWNER, seatAck: opts.seatAck === undefined ? ok : opts.seatAck, ...(opts.ackTimeoutMs ? { ackTimeoutMs: opts.ackTimeoutMs } : {}) },
    method, new URL(path, "http://127.0.0.1"),
  );
const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    if (e instanceof RouteError) return `${e.status} ${e.code}`;
    throw e;
  }
};

describe("onboardingRoute", () => {
  it("the full path: state, buy one block on the ACK, activate", async () => {
    const s = setup();
    expect(await call(s, "/api/onboarding")).toEqual({
      status: "draft", vertical: "Farm", seatBlocksPurchased: 0, purchasePending: false, seednodeConfigured: true, seatsPerBlock: 5, blockPriceZAR: 100,
    });
    expect(await status(call(s, "/api/onboarding/activate", "POST"))).toBe("409 SEAT_BLOCK_REQUIRED"); // cannot skip step 2
    const ack = vi.fn(ok);
    expect(await call(s, "/api/onboarding/seat-block", "POST", { seatAck: ack })).toEqual({ seatBlocksPurchased: 1 });
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ hubId: s.hubId, blocks: 1 }), expect.any(AbortSignal));
    expect(await status(call(s, "/api/onboarding/seat-block", "POST"))).toBe("409 ALREADY_HAS_SEATS");
    expect(await call(s, "/api/onboarding/activate", "POST")).toEqual({ status: "active" });
    expect(getHubStatus(s.db, s.hubId)).toBe("active");
    expect(await status(call(s, "/api/onboarding/activate", "POST"))).toBe("409 NOT_DRAFT");
  });

  it("no Seednode configured: the purchase is refused and nothing changes", async () => {
    const s = setup();
    expect(await call(s, "/api/onboarding", "GET", { seatAck: null })).toMatchObject({ seednodeConfigured: false });
    expect(await status(call(s, "/api/onboarding/seat-block", "POST", { seatAck: null }))).toBe("409 NO_SEEDNODE");
    expect(getOnboardingState(s.db, s.hubId)).toMatchObject({ seatBlocksPurchased: 0, purchasePending: false });
  });

  it("no ACK in time, or a refusal: no seats are added (no optimistic unlock)", async () => {
    const s = setup();
    const never: SeednodeAckFn = (_r, signal) => new Promise((_ok, fail) => signal.addEventListener("abort", () => fail(new Error("aborted"))));
    expect(await status(call(s, "/api/onboarding/seat-block", "POST", { seatAck: never, ackTimeoutMs: 50 }))).toBe("504 ACK_TIMEOUT");
    expect(await status(call(s, "/api/onboarding/seat-block", "POST", { seatAck: async () => { throw new Error("no funds"); } }))).toBe("502 ACK_REJECTED");
    expect(getOnboardingState(s.db, s.hubId)).toMatchObject({ seatBlocksPurchased: 0, purchasePending: false });
    expect(await status(call(s, "/api/onboarding/activate", "POST"))).toBe("409 SEAT_BLOCK_REQUIRED");
  });

  it("while an ACK is outstanding the state says so and a second purchase is refused", async () => {
    const s = setup();
    let release!: () => void;
    const slow: SeednodeAckFn = () => new Promise<void>((r) => (release = r));
    const first = call(s, "/api/onboarding/seat-block", "POST", { seatAck: slow });
    expect(await call(s, "/api/onboarding")).toMatchObject({ purchasePending: true, seatBlocksPurchased: 0 });
    expect(await status(call(s, "/api/onboarding/seat-block", "POST"))).toBe("409 PURCHASE_IN_PROGRESS");
    release();
    expect(await first).toEqual({ seatBlocksPurchased: 1 });
  });

  it("only an owner or admin may buy or activate; reading is open to any UI user", async () => {
    const s = setup();
    expect(await status(call(s, "/api/onboarding/seat-block", "POST", { user: STAFF }))).toBe("403 NOT_ALLOWED");
    expect(await status(call(s, "/api/onboarding/activate", "POST", { user: "did:key:z6MkStranger" }))).toBe("403 NOT_ALLOWED");
    expect(await status(call(s, "/api/onboarding", "GET", { user: STAFF }))).toBe(200);
  });

  it("errors: wrong methods, unknown paths, a query; other paths are not handled here", async () => {
    const s = setup();
    expect(await status(call(s, "/api/onboarding", "POST"))).toBe("405 METHOD_NOT_ALLOWED");
    expect(await status(call(s, "/api/onboarding/activate"))).toBe("405 METHOD_NOT_ALLOWED");
    expect(await status(call(s, "/api/onboarding/other", "POST"))).toBe("404 NOT_FOUND");
    expect(await status(call(s, "/api/onboarding?x=1"))).toBe("400 BAD_QUERY");
    expect(await call(s, "/api/onboardingx")).toBeNull();
    expect(await call(s, "/api/hub")).toBeNull();
  });
});
