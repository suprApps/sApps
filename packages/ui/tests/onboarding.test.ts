// TASK-UI-013: onboarding rules, words, and the tenancy calls.
import { afterEach, describe, expect, it, vi } from "vitest";
import { canActivate, modulesFor, stepError, VERTICAL_LABEL } from "../src/lib/onboarding.js";
import { activateHub, buySeatBlock, getOnboarding, setTenancyPort } from "../src/lib/services/tenancyApi.js";
import { hubPorts, HubApiError } from "../src/lib/services/hubApi.js";

const STATE = { status: "draft", vertical: "Farm", seatBlocksPurchased: 0, purchasePending: false, seednodeConfigured: true, seatsPerBlock: 5, blockPriceZAR: 100 };
afterEach(() => setTenancyPort(null));

describe("onboarding rules", () => {
  it("activate needs a confirmed block; the rule pack names the modules", () => {
    expect(canActivate({ seatBlocksPurchased: 0 })).toBe(false);
    expect(canActivate({ seatBlocksPurchased: 1 })).toBe(true);
    expect(modulesFor("Farm")).toContain("Plan to inventory");
    expect(modulesFor("Reseller")).not.toContain("Bills of materials");
    expect(VERTICAL_LABEL.RealEstate).toBe("Real estate");
  });

  it("every refusal has plain words; unknown codes get a general line", () => {
    for (const code of ["NO_SEEDNODE", "ACK_TIMEOUT", "ACK_REJECTED", "PURCHASE_IN_PROGRESS", "ALREADY_HAS_SEATS", "SEAT_BLOCK_REQUIRED", "NOT_ALLOWED", "NOT_DRAFT", "not-connected"]) {
      expect(stepError(code)).not.toBe(stepError("SOMETHING_ELSE"));
    }
    expect(stepError("ACK_TIMEOUT")).toContain("nothing was charged");
  });
});

describe("tenancyApi: onboarding", () => {
  it("not connected, a strict answer, and the Hub's error code", async () => {
    expect(await getOnboarding()).toEqual({ ok: false, code: "not-connected" });
    const port = { getHubSnapshot: vi.fn(), getOnboarding: vi.fn(async (): Promise<unknown> => STATE), buySeatBlock: vi.fn(), activate: vi.fn() };
    setTenancyPort(port);
    expect(await getOnboarding()).toEqual({ ok: true, data: STATE });
    port.getOnboarding.mockResolvedValueOnce({ ...STATE, seatRoster: [] });
    expect(await getOnboarding()).toEqual({ ok: false, code: "failed" });
    port.buySeatBlock.mockRejectedValueOnce(new HubApiError(409, "NO_SEEDNODE"));
    expect(await buySeatBlock()).toEqual({ ok: false, code: "NO_SEEDNODE" });
    port.buySeatBlock.mockResolvedValueOnce({ seatBlocksPurchased: 1 });
    expect(await buySeatBlock()).toEqual({ ok: true, data: { seatBlocksPurchased: 1 } });
    port.activate.mockResolvedValueOnce({ status: "active" });
    expect(await activateHub()).toEqual({ ok: true, data: { status: "active" } });
  });

  it("the Hub port POSTs with the token and reads a safe error code", async () => {
    const doFetch = vi.fn(async () => new Response(JSON.stringify({ code: "ACK_TIMEOUT" }), { status: 504 }));
    const ports = hubPorts("t".repeat(40), doFetch as unknown as typeof fetch);
    await expect(ports.tenancy.buySeatBlock!()).rejects.toMatchObject({ status: 504, code: "ACK_TIMEOUT" });
    const [path, init] = doFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect([path, init.method]).toEqual(["/api/onboarding/seat-block", "POST"]);
    doFetch.mockResolvedValueOnce(new Response(JSON.stringify({ code: "<script>" }), { status: 409 }));
    await expect(ports.tenancy.activate!()).rejects.toMatchObject({ status: 409, code: null });
  });
});
