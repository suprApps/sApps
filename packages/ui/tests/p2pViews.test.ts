// TASK-UI-022: Procure-to-Pay helpers, the domain API calls, and the mismatch alert.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "svelte/server";
import {
  DomainHttpError, getPurchaseOrder, listPurchaseOrders, resolveMatchException, setDomainPort, type PoSummary,
} from "../src/lib/services/domainApi.js";
import { hubPorts } from "../src/lib/services/hubApi.js";
import { ageDays, exceptionConflict, exceptionSync, money, shortDid, sortFrom, sortHref, sortPurchaseOrders } from "../src/lib/p2pView.js";
import { diffFields } from "../src/lib/stores/conflict.js";
import MatchExceptionAlert from "../src/lib/components/erp/MatchExceptionAlert.svelte";

const SUP_A = "did:key:z6MkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1";
const SUP_B = "did:key:z6MkBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2";
const po = (n: number, over: Partial<PoSummary> = {}): PoSummary => ({
  poId: `0000000${n}-0000-4000-8000-000000000000`, supplierDid: SUP_A, supplierName: null, status: "acknowledged", currency: "ZAR", totalMinor: 1_000 * n,
  lineCount: 1, openExceptions: 0, disputedExceptions: 0, sync: "synced", createdAt: `2026-11-0${n}T00:00:00.000Z`, updatedAt: `2026-11-0${n}T00:00:00.000Z`, ...over,
});
const EXC = { exceptionId: "e0000000-0000-4000-8000-000000000000", lineId: "10000000-0000-4000-8000-000000000000", sku: "SEED", invoiceNumber: "INV-7", status: "open" as const, createdAt: "2026-12-06T00:00:00.000Z", resolvedAt: null };

afterEach(() => setDomainPort(null));

describe("sorting", () => {
  // The Hub sends newest first: 3, 2, 1.
  const list = [po(3, { status: "paid", supplierDid: SUP_B }), po(2, { status: "draft" }), po(1, { status: "received", supplierDid: SUP_B })];
  const ids = (l: PoSummary[]) => l.map((p) => p.poId[7]);

  it("by age, value, status and supplier, both ways; ties keep the Hub's order", () => {
    expect(ids(sortPurchaseOrders(list, { key: "age", dir: "asc" }))).toEqual(["3", "2", "1"]);
    expect(ids(sortPurchaseOrders(list, { key: "age", dir: "desc" }))).toEqual(["1", "2", "3"]);
    expect(ids(sortPurchaseOrders(list, { key: "value", dir: "desc" }))).toEqual(["3", "2", "1"]);
    expect(ids(sortPurchaseOrders(list, { key: "value", dir: "asc" }))).toEqual(["1", "2", "3"]);
    expect(ids(sortPurchaseOrders(list, { key: "status", dir: "asc" }))).toEqual(["2", "1", "3"]); // lifecycle order
    expect(ids(sortPurchaseOrders(list, { key: "supplier", dir: "asc" }))).toEqual(["2", "3", "1"]);
    expect(ids(list)).toEqual(["3", "2", "1"]); // not changed in place
  });

  it("reads the sort from the URL and builds header links", () => {
    expect(sortFrom(new URLSearchParams(""))).toEqual({ key: "age", dir: "asc" });
    expect(sortFrom(new URLSearchParams("sort=value&dir=desc"))).toEqual({ key: "value", dir: "desc" });
    expect(sortFrom(new URLSearchParams("sort=evil&dir=sideways"))).toEqual({ key: "age", dir: "asc" });
    expect(sortHref({ key: "value", dir: "asc" }, "value", null)).toBe("/hub/p2p?sort=value&dir=desc");
    expect(sortHref({ key: "value", dir: "desc" }, "value", "draft")).toBe("/hub/p2p?status=draft&sort=value&dir=asc");
    expect(sortHref({ key: "age", dir: "desc" }, "supplier", null)).toBe("/hub/p2p?sort=supplier&dir=asc");
  });
});

describe("labels", () => {
  it("age in whole days, never negative", () => {
    const now = Date.parse("2026-12-05T12:00:00.000Z");
    expect(ageDays("2026-12-01T00:00:00.000Z", now)).toBe(4);
    expect(ageDays("2026-12-09T00:00:00.000Z", now)).toBe(0);
    expect(ageDays("garbage", now)).toBe(0);
  });

  it("money from minor units, and short DIDs", () => {
    expect(money(123_450, "ZAR")).toBe("R 1 234.50");
    expect(money(1_200, "USD")).toBe("USD 12.00");
    expect(shortDid(SUP_A)).toBe("did:key:z6MkA…AAAA1");
    expect(shortDid("did:key:short")).toBe("did:key:short");
  });

  it("a mismatch as a conflict record: local is our order and receipt, remote the invoice", async () => {
    const dispute = vi.fn(async () => ({ ok: true as const, data: null }));
    const accept = vi.fn(async () => ({ ok: true as const, data: null }));
    const price = exceptionConflict({ ...EXC, field: "price", poValue: 2_500, grnValue: 2_500, invoiceValue: 2_600 }, "ZAR", { dispute, accept });
    expect(price).toMatchObject({ id: EXC.exceptionId, title: "Unit price differs on SEED", localLabel: "Your order and receipt", remoteLabel: "Supplier invoice INV-7" });
    expect(diffFields(price.localVersion, price.remoteVersion)).toEqual([
      { field: "Item", local: "SEED", remote: "SEED", differs: false },
      { field: "Unit price", local: "R 25.00", remote: "R 26.00", differs: true },
    ]);
    await price.onAcceptLocal();
    expect(dispute).toHaveBeenCalledTimes(1);
    await price.onAcceptRemote();
    expect(accept).toHaveBeenCalledTimes(1);

    const qty = exceptionConflict({ ...EXC, field: "quantity", poValue: 10, grnValue: 8, invoiceValue: 10 }, "ZAR", { dispute, accept });
    expect(qty.title).toBe("Quantity differs on SEED");
    expect(diffFields(qty.localVersion, qty.remoteVersion).filter((r) => r.differs)).toEqual([
      { field: "Quantity (received / billed)", local: "8", remote: "10", differs: true },
    ]);
  });

  it("exception badges: open is a conflict, disputed waits, resolved is done", () => {
    expect(exceptionSync({ ...EXC, field: "price", poValue: 1, grnValue: 1, invoiceValue: 2 })).toBe("conflict");
    expect(exceptionSync({ ...EXC, status: "disputed", resolvedAt: "x", field: "price", poValue: 1, grnValue: 1, invoiceValue: 2 })).toBe("pending");
    expect(exceptionSync({ ...EXC, status: "resolved", resolvedAt: "x", field: "price", poValue: 1, grnValue: 1, invoiceValue: 2 })).toBe("synced");
  });
});

describe("diffFields", () => {
  it("keeps local order, adds remote-only fields, marks differences, and fills a missing side", () => {
    expect(diffFields({ A: "1", B: "2" }, { B: "3", C: "4" })).toEqual([
      { field: "A", local: "1", remote: "–", differs: true },
      { field: "B", local: "2", remote: "3", differs: true },
      { field: "C", local: "–", remote: "4", differs: true },
    ]);
    expect(diffFields({ A: "1" }, { A: "1" })).toEqual([{ field: "A", local: "1", remote: "1", differs: false }]);
  });
});

describe("domainApi: purchasing", () => {
  it("lists and reads orders through strict schemas", async () => {
    const get = vi.fn(async (_path: string): Promise<unknown> => ({ orders: [po(1)] }));
    setDomainPort({ get });
    expect(await listPurchaseOrders("draft")).toEqual({ ok: true, data: [po(1)] });
    expect(get).toHaveBeenCalledWith("/api/p2p/orders?status=draft");
    get.mockResolvedValueOnce({ orders: [{ ...po(1), hubId: "farm" }] }); // an extra field is refused
    expect(await listPurchaseOrders()).toEqual({ ok: false, reason: "failed" });
    get.mockResolvedValueOnce({ order: { ...po(1), lines: [], grns: [{ grnId: EXC.exceptionId, receivedAt: "x", notes: null, receivedBy: "did:key:z", lines: [] }], invoices: [], exceptions: [] } });
    expect(await getPurchaseOrder("a/b")).toEqual({ ok: false, reason: "failed" });
    expect(get).toHaveBeenLastCalledWith("/api/p2p/orders/a%2Fb");
  });

  it("resolve: POSTs once, maps 409 to rejected, and is not-connected without a post port", async () => {
    setDomainPort({ get: vi.fn() });
    expect(await resolveMatchException(EXC.exceptionId)).toEqual({ ok: false, reason: "not-connected" });
    const post = vi.fn(async () => ({ exceptionId: EXC.exceptionId, poId: po(1).poId, poStatus: "invoiced" }));
    setDomainPort({ get: vi.fn(), post });
    expect(await resolveMatchException(EXC.exceptionId)).toMatchObject({ ok: true, data: { poStatus: "invoiced" } });
    expect(post).toHaveBeenCalledWith(`/api/p2p/exceptions/${EXC.exceptionId}/resolve`);
    post.mockRejectedValueOnce(new DomainHttpError(409));
    expect(await resolveMatchException(EXC.exceptionId)).toEqual({ ok: false, reason: "rejected" });
  });

  it("the Hub port sends the POST with the token and no body", async () => {
    const doFetch = vi.fn(async () => new Response(JSON.stringify({ ok: 1 }), { status: 200 }));
    await hubPorts("t".repeat(40), doFetch as unknown as typeof fetch).domain.post!("/api/p2p/exceptions/x/resolve");
    const [path, init] = doFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe("/api/p2p/exceptions/x/resolve");
    expect(init).toMatchObject({ method: "POST", credentials: "omit", headers: { authorization: `Bearer ${"t".repeat(40)}` } });
    expect(init.body).toBeUndefined();
  });
});

describe("MatchExceptionAlert", () => {
  it("is an alert with words, not colour alone", () => {
    const one = render(MatchExceptionAlert, { props: { count: 1, onreview: () => {} } }).body;
    expect(one).toContain('role="alert"');
    expect(one).toContain("1 invoice mismatch needs");
    expect(one).toContain("Review and resolve");
    expect(render(MatchExceptionAlert, { props: { count: 3, onreview: () => {} } }).body).toContain("3 invoice mismatches need");
  });
});
