// TASK-UI-022 (domain side): PO list and detail views, sync state, and resolving a match exception.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { inventory, matchExceptions, purchaseOrders } from "../src/db/schema.js";
import { createPO, STRICT_TOLERANCE } from "../src/procure-to-pay/rules.js";
import {
  disputeMatchException, MatchExceptionAlreadyResolved, MatchExceptionNotFound, receiveGoods, recordInvoice, resolveMatchException, savePurchaseOrder,
} from "../src/procure-to-pay/service.js";
import { lineTotalMinor } from "../src/procure-to-pay/schemas.js";
import {
  getPurchaseOrderView, lineMatchState, listPurchaseOrders, poSyncState, PoListFilterSchema, PoSummarySchema,
} from "../src/procure-to-pay/views.js";

const NOW = new Date("2026-12-01T10:00:00.000Z");
const SUPPLIER = "did:key:z6MkSupplierAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER = "did:key:z6MkOtherBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const RECEIVER = "did:key:z6MkReceiverCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const ids = () => randomUUID;

function setup() {
  const db = createErpDb(":memory:");
  runMigrations(db);
  for (const sku of ["SEED", "TWINE"]) db.insert(inventory).values({ id: `inv-${sku}`, hubId: "farm", sku, description: sku, unit: "ea", updatedAt: "x" }).run();
  return db;
}
type Db = ReturnType<typeof setup>;

function po(db: Db, opts: { status?: string; supplier?: string; at?: string } = {}) {
  const L1 = randomUUID();
  const L2 = randomUUID();
  const draft = createPO({
    id: randomUUID(), hubId: "farm", supplierDid: opts.supplier ?? SUPPLIER, currency: "ZAR", now: opts.at ? new Date(opts.at) : NOW,
    lines: [
      { id: L1, sku: "SEED", description: "Seed", quantity: 10, unitPriceMinor: 2_500 },
      { id: L2, sku: "TWINE", description: "Twine", quantity: 4, unitPriceMinor: 500 },
    ],
  });
  savePurchaseOrder(db, { ...draft, status: opts.status ?? "acknowledged" });
  return { id: draft.id, L1, L2 };
}
const receive = (db: Db, poId: string, lines: Array<[string, number]>, at = "2026-12-05T08:00:00.000Z") =>
  receiveGoods(db, {
    id: randomUUID(), poId, receivedBy: RECEIVER, receivedAt: at, notes: "Dock 2",
    lines: lines.map(([poLineId, received]) => ({ id: randomUUID(), poLineId, received })),
  }, { newId: ids(), now: NOW });
const invoice = (db: Db, poId: string, lines: Array<[string, number, number]>) =>
  recordInvoice(db, {
    id: randomUUID(), poId, supplierDid: SUPPLIER, invoiceNumber: `INV-${randomUUID().slice(0, 6)}`, currency: "ZAR",
    totalMinor: lines.reduce((s, [, q, p]) => s + lineTotalMinor(q, p), 0),
    issuedAt: "2026-12-06T00:00:00.000Z", createdAt: "2026-12-06T00:00:00.000Z",
    lines: lines.map(([poLineId, quantity, unitPriceMinor]) => ({ id: randomUUID(), poLineId, quantity, unitPriceMinor })),
  }, { tolerance: STRICT_TOLERANCE, newId: ids(), now: NOW });
const statusOf = (db: Db, id: string) => db.select().from(purchaseOrders).where(eq(purchaseOrders.id, id)).get()!.status;

describe("poSyncState and lineMatchState (pure)", () => {
  it("an open exception is a conflict, pending waits, a draft was never shared", () => {
    expect(poSyncState({ status: "invoiced", openExceptions: 1 })).toBe("conflict");
    expect(poSyncState({ status: "draft", openExceptions: 1 })).toBe("conflict");
    expect(poSyncState({ status: "pending", openExceptions: 0 })).toBe("pending");
    expect(poSyncState({ status: "draft", openExceptions: 0 })).toBeNull();
    for (const s of ["acknowledged", "received", "invoiced", "paid", "cancelled"]) expect(poSyncState({ status: s, openExceptions: 0 })).toBe("synced");
  });

  it("line state: open wins, then resolved, then invoiced or not", () => {
    expect(lineMatchState(5, [{ status: "resolved" }, { status: "open" }])).toBe("exception");
    expect(lineMatchState(5, [{ status: "resolved" }])).toBe("resolved");
    expect(lineMatchState(5, [])).toBe("matched");
    expect(lineMatchState(null, [])).toBe("not-invoiced");
  });
});

describe("listPurchaseOrders", () => {
  it("newest first with line count, exception count and sync state; filters by status and supplier", () => {
    const db = setup();
    const a = po(db, { at: "2026-11-01T00:00:00.000Z", status: "pending" });
    const b = po(db, { at: "2026-11-02T00:00:00.000Z", supplier: OTHER, status: "draft" });
    const c = po(db, { at: "2026-11-03T00:00:00.000Z" });
    receive(db, c.id, [[c.L1, 10], [c.L2, 4]]);
    invoice(db, c.id, [[c.L1, 10, 2_600]]); // price differs: one open exception

    const list = listPurchaseOrders(db);
    expect(list.map((p) => p.poId)).toEqual([c.id, b.id, a.id]);
    expect(list[0]).toMatchObject({ lineCount: 2, openExceptions: 1, sync: "conflict", totalMinor: 27_000, status: "received" });
    expect(list[1]).toMatchObject({ sync: null, supplierDid: OTHER });
    expect(list[2]).toMatchObject({ sync: "pending", openExceptions: 0 });
    for (const p of list) expect(() => PoSummarySchema.parse(p)).not.toThrow();

    expect(listPurchaseOrders(db, { status: "draft" }).map((p) => p.poId)).toEqual([b.id]);
    expect(listPurchaseOrders(db, { supplier: OTHER }).map((p) => p.poId)).toEqual([b.id]);
    expect(listPurchaseOrders(db, { limit: 1 })).toHaveLength(1);
    expect(listPurchaseOrders(setup())).toEqual([]);
  });

  it("supplier names come from the injected lookup, null without one", () => {
    const db = setup();
    const a = po(db);
    const b = po(db, { supplier: OTHER });
    const hubNameOf = (d: string) => (d === SUPPLIER ? "Seed Co" : null);
    const byId = new Map(listPurchaseOrders(db, {}, { hubNameOf }).map((p) => [p.poId, p.supplierName]));
    expect([byId.get(a.id), byId.get(b.id)]).toEqual(["Seed Co", null]);
    expect(getPurchaseOrderView(db, a.id, { hubNameOf })!.supplierName).toBe("Seed Co");
    expect(listPurchaseOrders(db).every((p) => p.supplierName === null)).toBe(true);
  });

  it("the filter is strict", () => {
    for (const bad of [{ status: "lost" }, { supplier: "bob" }, { limit: 0 }, { limit: 501 }, { other: 1 }]) {
      expect(PoListFilterSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("getPurchaseOrderView", () => {
  it("lines with received and invoiced totals, receipts, invoices and exceptions; no actor DIDs", () => {
    const db = setup();
    const p = po(db);
    receive(db, p.id, [[p.L1, 6]], "2026-12-04T08:00:00.000Z");
    receive(db, p.id, [[p.L1, 4], [p.L2, 4]], "2026-12-05T08:00:00.000Z");
    invoice(db, p.id, [[p.L1, 10, 2_500], [p.L2, 5, 500]]); // TWINE: billed 5, received 4

    const view = getPurchaseOrderView(db, p.id)!;
    expect(view).toMatchObject({ poId: p.id, status: "received", sync: "conflict", openExceptions: 1 });
    const seed = view.lines.find((l) => l.sku === "SEED")!;
    const twine = view.lines.find((l) => l.sku === "TWINE")!;
    expect(seed).toMatchObject({ quantity: 10, received: 10, invoiced: 10, match: "matched", lineTotalMinor: 25_000 });
    expect(twine).toMatchObject({ quantity: 4, received: 4, invoiced: 5, match: "exception" });
    expect(view.grns.map((g) => g.lines.length)).toEqual([1, 2]);
    expect(view.grns[0]).toMatchObject({ notes: "Dock 2", lines: [{ sku: "SEED", received: 6 }] });
    expect(view.invoices).toHaveLength(1);
    expect(view.exceptions).toEqual([expect.objectContaining({
      sku: "TWINE", field: "quantity", poValue: 4, grnValue: 4, invoiceValue: 5, status: "open", resolvedAt: null,
      invoiceNumber: view.invoices[0]!.invoiceNumber,
    })]);
    const text = JSON.stringify(view);
    expect(text).not.toContain(RECEIVER);
    expect(text).not.toContain("\"farm\"");
  });

  it("a PO with nothing received or invoiced", () => {
    const db = setup();
    const p = po(db, { status: "draft" });
    const view = getPurchaseOrderView(db, p.id)!;
    expect(view.lines.every((l) => l.received === 0 && l.invoiced === null && l.match === "not-invoiced")).toBe(true);
    expect([view.grns, view.invoices, view.exceptions]).toEqual([[], [], []]);
    expect(view.sync).toBeNull();
  });

  it("null for an unknown or malformed id", () => {
    const db = setup();
    expect(getPurchaseOrderView(db, randomUUID())).toBeNull();
    expect(getPurchaseOrderView(db, "x' OR 1=1 --")).toBeNull();
  });
});

describe("resolveMatchException", () => {
  it("resolves one; the last one moves a fully received PO to invoiced", () => {
    const db = setup();
    const p = po(db);
    receive(db, p.id, [[p.L1, 10], [p.L2, 4]]);
    const { exceptions } = invoice(db, p.id, [[p.L1, 11, 2_600], [p.L2, 4, 500]]); // SEED: quantity and price
    expect(exceptions).toHaveLength(2);

    const later = new Date("2026-12-07T00:00:00.000Z");
    expect(resolveMatchException(db, exceptions[0]!.id, { now: later })).toEqual({ exceptionId: exceptions[0]!.id, poId: p.id, poStatus: "received" });
    expect(statusOf(db, p.id)).toBe("received");
    expect(resolveMatchException(db, exceptions[1]!.id, { now: later }).poStatus).toBe("invoiced");
    expect(statusOf(db, p.id)).toBe("invoiced");

    const row = db.select().from(matchExceptions).where(eq(matchExceptions.id, exceptions[0]!.id)).get()!;
    expect(row).toMatchObject({ status: "resolved", resolvedAt: later.toISOString() });
    const view = getPurchaseOrderView(db, p.id)!;
    expect(view).toMatchObject({ sync: "synced", openExceptions: 0 });
    expect(view.lines.find((l) => l.sku === "SEED")!.match).toBe("resolved");
  });

  it("a PO not fully received stays as it is", () => {
    const db = setup();
    const p = po(db);
    receive(db, p.id, [[p.L1, 8]]);
    const { exceptions } = invoice(db, p.id, [[p.L1, 10, 2_500]]);
    expect(resolveMatchException(db, exceptions[0]!.id).poStatus).toBe("acknowledged");
  });

  it("dispute keeps our figures: the PO stays received (unpaid) and reads pending, not synced", () => {
    const db = setup();
    const p = po(db);
    receive(db, p.id, [[p.L1, 10], [p.L2, 4]]);
    const { exceptions } = invoice(db, p.id, [[p.L1, 10, 2_600], [p.L2, 4, 500]]);
    const at = new Date("2026-12-07T00:00:00.000Z");
    expect(disputeMatchException(db, exceptions[0]!.id, { now: at })).toEqual({ exceptionId: exceptions[0]!.id, poId: p.id, poStatus: "received" });
    expect(statusOf(db, p.id)).toBe("received");
    const row = db.select().from(matchExceptions).where(eq(matchExceptions.id, exceptions[0]!.id)).get()!;
    expect(row).toMatchObject({ status: "disputed", resolvedAt: at.toISOString() });
    const view = getPurchaseOrderView(db, p.id)!;
    expect(view).toMatchObject({ openExceptions: 0, disputedExceptions: 1, sync: "pending" });
    expect(view.lines.find((l) => l.sku === "SEED")!.match).toBe("disputed");
    expect(view.exceptions[0]).toMatchObject({ status: "disputed", resolvedAt: at.toISOString() });
    expect(() => disputeMatchException(db, exceptions[0]!.id)).toThrow(MatchExceptionAlreadyResolved);
    expect(() => resolveMatchException(db, exceptions[0]!.id)).toThrow(MatchExceptionAlreadyResolved);
    expect(() => disputeMatchException(db, randomUUID())).toThrow(MatchExceptionNotFound);
  });

  it("a disputed mismatch stops the PO becoming invoiced when another is resolved", () => {
    const db = setup();
    const p = po(db);
    receive(db, p.id, [[p.L1, 10], [p.L2, 4]]);
    const { exceptions } = invoice(db, p.id, [[p.L1, 11, 2_600], [p.L2, 4, 500]]); // SEED: quantity and price
    disputeMatchException(db, exceptions[0]!.id);
    expect(resolveMatchException(db, exceptions[1]!.id).poStatus).toBe("received");
    expect(getPurchaseOrderView(db, p.id)).toMatchObject({ status: "received", sync: "pending" });
  });

  it("the sync and line rules for disputes (pure)", () => {
    expect(poSyncState({ status: "received", openExceptions: 0, disputedExceptions: 1 })).toBe("pending");
    expect(poSyncState({ status: "received", openExceptions: 1, disputedExceptions: 1 })).toBe("conflict");
    expect(lineMatchState(5, [{ status: "resolved" }, { status: "disputed" }])).toBe("disputed");
    expect(lineMatchState(5, [{ status: "disputed" }, { status: "open" }])).toBe("exception");
  });

  it("unknown id and a second resolve are refused, and nothing changes", () => {
    const db = setup();
    const p = po(db);
    receive(db, p.id, [[p.L1, 10], [p.L2, 4]]);
    const { exceptions } = invoice(db, p.id, [[p.L1, 10, 2_600], [p.L2, 4, 500]]);
    expect(() => resolveMatchException(db, randomUUID())).toThrow(MatchExceptionNotFound);
    resolveMatchException(db, exceptions[0]!.id);
    const before = statusOf(db, p.id);
    expect(() => resolveMatchException(db, exceptions[0]!.id)).toThrow(MatchExceptionAlreadyResolved);
    expect(statusOf(db, p.id)).toBe(before);
  });
});
