// TASK-UI-032: the public catalogue's search, its API call, and the privacy of the rendered page.
import { describe, expect, it, vi } from "vitest";
import { render } from "svelte/server";
import { cleanSearch, getPublicCatalogue, type PublicCatalogue, type PublicMenuItem } from "../src/lib/consumer/publicApi.js";
import CataloguePage from "../src/routes/(consumer)/catalogue/[hubId]/+page.svelte";

const HUB = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const item = (n: number, over: Partial<PublicMenuItem> = {}): PublicMenuItem => ({
  itemId: `0000000${n}-0000-4000-8000-000000000000`, name: `Item ${n}`, description: "", category: null, priceMinor: 1_000 * n, currency: "ZAR", available: true, ...over,
});
const catalogue = (items: PublicMenuItem[], over: Partial<PublicCatalogue> = {}): PublicCatalogue => ({ hub: { name: "Green Farm" }, categories: ["Grain"], total: items.length, items, ...over });
const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const PRIVATE = ["costOfGoods", "supplierMargin", "unitCost", "lotId", "agentConfig", "costMinor", "seatRoster", "billing", "position", "updatedAt"];
type PageData = { hubId: string; search: { q?: string; category?: string }; catalogue: Awaited<ReturnType<typeof getPublicCatalogue>> };
const page = (data: PageData) => render(CataloguePage, { props: { data } }).body;

describe("search", () => {
  it("is trimmed, cut to size, and leaves empty parts out", () => {
    expect(cleanSearch({ q: "  maize  ", category: "" })).toEqual({ q: "maize" });
    expect(cleanSearch({})).toEqual({});
    expect(cleanSearch({ q: "x".repeat(150), category: "y".repeat(80) })).toEqual({ q: "x".repeat(100), category: "y".repeat(50) });
  });
});

describe("getPublicCatalogue", () => {
  it("sends the search with no credentials and checks the answer strictly", async () => {
    const ok = answer(200, catalogue([item(1)]));
    expect(await getPublicCatalogue(HUB, { q: "maize meal", category: "Grain" }, ok)).toEqual({ ok: true, data: catalogue([item(1)]) });
    const [path, init] = (ok as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]!;
    expect([path, init.credentials]).toEqual([`/public/v1/hubs/${HUB}/catalogue?q=maize+meal&category=Grain`, "omit"]);
    expect(await getPublicCatalogue(HUB, {}, answer(200, catalogue([{ ...item(1), costMinor: 400 } as PublicMenuItem])))).toEqual({ ok: false, why: "failed" });
    expect(await getPublicCatalogue(HUB, {}, answer(404, { code: "NOT_FOUND" }))).toEqual({ ok: false, why: "closed" });
    expect(await getPublicCatalogue("not-a-hub", {}, ok)).toEqual({ ok: false, why: "closed" });
  });
});

describe("the catalogue page", () => {
  it("lists items with price and availability, no private field and no Hub link", () => {
    const html = page({ hubId: HUB, search: {}, catalogue: { ok: true, data: catalogue([item(1, { name: "Maize, 50 kg", category: "Grain", description: "Yellow" }), item(2, { name: "Bean seed", available: false })]) } });
    for (const text of ["Green Farm", "Maize, 50 kg", "Yellow", "R 10.00", "Bean seed", "Not available right now", "2 items"]) expect(html).toContain(text);
    for (const word of PRIVATE) expect(html).not.toContain(word);
    expect(html).not.toMatch(/href="\/hub/);
    expect(html).toContain('method="GET"');
  });

  it("says when nothing matches, when there are more than shown, and when it is closed", () => {
    expect(page({ hubId: HUB, search: { q: "zzz" }, catalogue: { ok: true, data: catalogue([], { total: 0 }) } })).toContain("Nothing matches that search.");
    expect(page({ hubId: HUB, search: {}, catalogue: { ok: true, data: catalogue([], { total: 0 }) } })).toContain("The catalogue is empty right now.");
    expect(page({ hubId: HUB, search: {}, catalogue: { ok: true, data: catalogue([item(1)], { total: 150 }) } })).toContain("Showing 1 of 150 items.");
    expect(page({ hubId: HUB, search: {}, catalogue: { ok: false, why: "closed" } })).toContain("This catalogue is not open right now.");
  });
});
