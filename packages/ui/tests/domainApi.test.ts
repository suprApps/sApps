// Domain API (UI side) and the inventory filters.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "svelte/server";
import { createRawSnippet } from "svelte";
import { setDomainPort, DomainHttpError, listProductionPlans, getInventoryLog, getLot, getProductionPlan } from "../src/lib/services/domainApi.js";
import { inventoryFilterFrom } from "../src/lib/p2iFilters.js";
import { currentVertical } from "../src/lib/stores/hub.js";
import VerticalGate from "../src/lib/guards/VerticalGate.svelte";

const PLAN = { planId: "p1", bomId: "b1", bomName: null, targetQty: 1, unit: "ea", scheduledAt: "2026-12-01T00:00:00.000Z", status: "draft", updatedAt: "2026-12-01T00:00:00.000Z" };
afterEach(() => {
  setDomainPort(null);
  currentVertical.set("Reseller");
});

describe("domainApi", () => {
  it("not connected: every call says so", async () => {
    expect(await listProductionPlans()).toEqual({ ok: false, reason: "not-connected" });
  });

  it("builds the path and checks the answer strictly", async () => {
    const get = vi.fn(async (_path: string): Promise<unknown> => ({ plans: [PLAN] }));
    setDomainPort({ get });
    expect(await listProductionPlans("draft")).toEqual({ ok: true, data: [PLAN] });
    expect(get).toHaveBeenCalledWith("/api/p2i/plans?status=draft");
    get.mockResolvedValueOnce({ plans: [{ ...PLAN, costOfGoods: 9 }] });
    expect(await listProductionPlans()).toEqual({ ok: false, reason: "failed" });
  });

  it("maps 404 and 403, and any other error to failed", async () => {
    const get = vi.fn();
    setDomainPort({ get });
    get.mockRejectedValueOnce(new DomainHttpError(404));
    expect(await getProductionPlan("x/../y")).toEqual({ ok: false, reason: "not-found" });
    expect(get).toHaveBeenCalledWith("/api/p2i/plans/x%2F..%2Fy");
    get.mockRejectedValueOnce(new DomainHttpError(403));
    expect(await getLot("l")).toEqual({ ok: false, reason: "not-enabled" });
    get.mockRejectedValueOnce(new Error("offline"));
    expect(await getInventoryLog({ sku: "A" })).toEqual({ ok: false, reason: "failed" });
  });
});

describe("inventoryFilterFrom", () => {
  it("keeps well-formed values and turns days into a UTC range", () => {
    const url = new URL("http://x/hub/p2i/inventory?sku=MAIZE&lot=11111111-2222-4333-8444-555555555555&reason=sale&from=2026-12-01&to=2026-12-02");
    expect(inventoryFilterFrom(url).query).toEqual({
      sku: "MAIZE", lotId: "11111111-2222-4333-8444-555555555555", reason: "sale", from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T23:59:59.999Z",
    });
  });
  it("drops bad values", () => {
    const url = new URL("http://x/hub/p2i/inventory?lot=nope&reason=theft&from=yesterday&to=2026-13");
    expect(inventoryFilterFrom(url)).toEqual({ form: { sku: "", lot: "", reason: "", from: "", to: "" }, query: {} });
  });
});

describe("VerticalGate", () => {
  const body = createRawSnippet(() => ({ render: () => "<p>inside</p>" }));
  const html = (props: Record<string, unknown>) => render(VerticalGate, { props: { children: body, ...props } }).body;
  it("shows content when the rule pack enables the module, else a notice", () => {
    currentVertical.set("Manufacturer");
    expect(html({ module: "P2I" })).toContain("inside");
    currentVertical.set("Reseller");
    expect(html({ module: "P2I" })).toContain("not available for your kind of Hub");
    expect(html({ module: "P2I" })).not.toContain("inside");
  });
  it("can also require one vertical", () => {
    currentVertical.set("Farm");
    expect(html({ vertical: "Farm" })).toContain("inside");
    expect(html({ vertical: "Eatery" })).not.toContain("inside");
  });
});
