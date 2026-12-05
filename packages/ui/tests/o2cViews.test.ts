// TASK-UI-023: Order-to-Cash layout by vertical, the domain API calls, and the amendment history.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "svelte/server";
import { getCustomerInvoice, getSalesOrder, listSalesOrders, setDomainPort, type Amendment } from "../src/lib/services/domainApi.js";
import { amendmentValues, salesLayout } from "../src/lib/o2cView.js";
import AmendmentHistory from "../src/lib/components/erp/AmendmentHistory.svelte";

const ID = "aaaaaaaa-1111-4111-8111-111111111111";
const LINE = "bbbbbbbb-2222-4222-8222-222222222222";
const summary = {
  orderId: ID, customerRef: "Tenant 4B", customerDid: null, variant: "Lease", status: "confirmed", currency: "ZAR", totalMinor: 10_200_000, lineCount: 1,
  lease: { leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: 850_000 }, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
};
const amendment = (over: Partial<Amendment> = {}): Amendment => ({
  amendmentId: "cccccccc-3333-4333-8333-333333333333", invoiceLineId: LINE, sku: "CHAIR", field: "price", oldValue: 12_000, newValue: 11_000,
  reason: "Loyalty discount", amendedBy: "Thandi", amendedAt: "2026-11-05T00:00:00.000Z", ...over,
});

afterEach(() => setDomainPort(null));

describe("salesLayout", () => {
  it("Real Estate reads as leases; every other vertical as sales orders", () => {
    expect(salesLayout("RealEstate")).toEqual({ title: "Leases", noun: "Lease", lease: true });
    for (const v of ["Reseller", "Manufacturer", "Farm", "Eatery", "Workshop"] as const) expect(salesLayout(v)).toEqual({ title: "Sales orders", noun: "Order", lease: false });
  });

  it("amendment values: money for a price, a number for a quantity", () => {
    expect(amendmentValues(amendment(), "ZAR")).toEqual({ field: "Unit price", from: "R 120.00", to: "R 110.00" });
    expect(amendmentValues(amendment({ field: "quantity", oldValue: 10, newValue: 8 }), "ZAR")).toEqual({ field: "Quantity", from: "10", to: "8" });
  });
});

describe("domainApi: sales", () => {
  it("lists, reads an order and an invoice through strict schemas", async () => {
    const get = vi.fn(async (_path: string): Promise<unknown> => ({ orders: [summary] }));
    setDomainPort({ get });
    expect(await listSalesOrders("confirmed")).toEqual({ ok: true, data: [summary] });
    expect(get).toHaveBeenCalledWith("/api/o2c/orders?status=confirmed");
    get.mockResolvedValueOnce({ orders: [{ ...summary, hubId: "mill" }] });
    expect(await listSalesOrders()).toEqual({ ok: false, reason: "failed" });
    get.mockResolvedValueOnce({ order: { ...summary, lines: [], dispatches: [{ dispatchId: LINE, dispatchedAt: "x", shipmentId: null, dispatchedBy: "did:key:z", lines: [] }], invoices: [] } });
    expect(await getSalesOrder(ID)).toEqual({ ok: false, reason: "failed" }); // an actor DID is refused
    expect(get).toHaveBeenLastCalledWith(`/api/o2c/orders/${ID}`);
    get.mockResolvedValueOnce({ invoice: {
      invoiceId: ID, invoiceNumber: "SI-1", status: "issued", totalMinor: 1, issuedAt: "x", dueAt: null, amendmentCount: 1,
      orderId: ID, orderVariant: "Standard", customerRef: "Cafe", currency: "ZAR", lines: [], amendments: [amendment()],
    } });
    expect(await getCustomerInvoice("a/b")).toMatchObject({ ok: true, data: { amendments: [{ amendedBy: "Thandi" }] } });
    expect(get).toHaveBeenLastCalledWith("/api/o2c/invoices/a%2Fb");
  });
});

describe("AmendmentHistory", () => {
  it("shows every record: date, line, field, old, new, reason and who", () => {
    const html = render(AmendmentHistory, { props: { currency: "ZAR", amendments: [
      amendment(),
      amendment({ amendmentId: "dddddddd-4444-4444-8444-444444444444", field: "quantity", oldValue: 10, newValue: 8, reason: "Two returned", amendedBy: "Unknown user", amendedAt: "2026-11-06T00:00:00.000Z" }),
    ] } }).body;
    expect(html.match(/data-testid="amendment-row"/g)).toHaveLength(2);
    for (const text of ["2026-11-05", "CHAIR", "Unit price", "R 120.00", "R 110.00", "Loyalty discount", "Thandi", "Quantity", "Two returned", "Unknown user"]) expect(html).toContain(text);
  });

  it("says so when there are no changes", () => {
    expect(render(AmendmentHistory, { props: { currency: "ZAR", amendments: [] } }).body).toContain("No changes since the invoice was issued.");
  });
});
