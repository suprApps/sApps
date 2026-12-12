// TASK-ERP-031 — P2P workflow: dispatch, goods receipt, three-way match
import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { generateKeyPair, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";
import { validateB2BMessage } from "@sapps/p2p-core-src/messaging/schema.js";
import { createErpDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import {
  crdtChanges, grns, grnLines, inventory, inventoryTransactions, matchExceptions,
  purchaseOrders, supplierInvoices,
} from "../src/db/schema.js";
import {
  createPO, validateGoodsReceipt, isFullyReceived, matchInvoice, buildPoDispatchMessage,
  InvalidGoodsReceipt, InvalidInvoice, InvalidPoStatus, invoicedByLine, NoGoodsReceipt, MissingInventoryItem, PoNotDispatchable,
  STRICT_TOLERANCE,
} from "../src/procure-to-pay/rules.js";
import {
  savePurchaseOrder, loadPurchaseOrder, dispatchPurchaseOrder, receiveGoods, recordInvoice,
  PoNotFound, resolveMatchException, type B2BCommandBus,
} from "../src/procure-to-pay/service.js";
import { lineTotalMinor } from "../src/procure-to-pay/schemas.js";

// Earlier than any real clock reading, so service calls that default `now` never precede the PO.
const NOW = new Date("2026-12-01T10:00:00.000Z");
const FARM = publicKeyToDID(generateKeyPair().publicKey);
const SUPPLIER = publicKeyToDID(generateKeyPair().publicKey);
const L1 = randomUUID();
const L2 = randomUUID();

function setup(opts: { skipItem?: string } = {}) {
  const db = createErpDb(":memory:");
  runMigrations(db);
  for (const sku of ["SEED", "TWINE"]) {
    if (sku === opts.skipItem) continue;
    db.insert(inventory).values({ id: `inv-${sku}`, hubId: "farm", sku, description: sku, unit: "ea", updatedAt: "x" }).run();
  }
  const po = createPO({
    id: randomUUID(), hubId: "farm", supplierDid: SUPPLIER, currency: "ZAR", now: NOW,
    lines: [
      { id: L1, sku: "SEED", description: "Seed", quantity: 10, unitPriceMinor: 2_500 },
      { id: L2, sku: "TWINE", description: "Twine", quantity: 4, unitPriceMinor: 500 },
    ],
  });
  savePurchaseOrder(db, po);
  return { db, po };
}

const stock = (db: ReturnType<typeof setup>["db"], sku: string) =>
  db.select().from(inventory).where(eq(inventory.sku, sku)).get()!.qtyOnHand;
const poStatus = (db: ReturnType<typeof setup>["db"], id: string) =>
  db.select().from(purchaseOrders).where(eq(purchaseOrders.id, id)).get()!.status;

const grnInput = (poId: string, lines: Array<[string, number, string?]>) => ({
  id: randomUUID(), poId, receivedBy: FARM, receivedAt: "2026-12-05T08:00:00.000Z",
  lines: lines.map(([poLineId, received, lotId]) => ({ id: randomUUID(), poLineId, received, ...(lotId ? { lotId } : {}) })),
});

const invoiceInput = (poId: string, lines: Array<[string, number, number]>, over = {}) => ({
  id: randomUUID(), poId, supplierDid: SUPPLIER, invoiceNumber: `INV-${randomUUID().slice(0, 6)}`, currency: "ZAR",
  totalMinor: lines.reduce((s, [, q, p]) => s + lineTotalMinor(q, p), 0),
  issuedAt: "2026-12-06T00:00:00.000Z", createdAt: "2026-12-06T00:00:00.000Z",
  lines: lines.map(([poLineId, quantity, unitPriceMinor]) => ({ id: randomUUID(), poLineId, quantity, unitPriceMinor })),
  ...over,
});

const ids = () => randomUUID;

describe("createPO", () => {
  it("builds a draft PO with computed totals", () => {
    const { po } = setup();
    expect(po.status).toBe("draft");
    expect(po.lines[0]!.lineTotalMinor).toBe(25_000);
    expect(po.totalMinor).toBe(27_000);
  });
  it("rejects invalid input", () => {
    expect(() => createPO({ id: randomUUID(), hubId: "h", supplierDid: SUPPLIER, currency: "ZAR", now: NOW, lines: [] })).toThrow();
  });
});

describe("dispatchPO", () => {
  const bus = () => {
    const emit = vi.fn();
    return { emit, bus: { emit } as B2BCommandBus };
  };

  it("emits the PO as a valid P2P B2B message and sets status pending", () => {
    const { db, po } = setup();
    const b = bus();
    const msg = dispatchPurchaseOrder(db, po.id, { bus: b.bus, fromHubDid: FARM, vertical: "Farm", now: NOW });

    expect(b.emit).toHaveBeenCalledTimes(1);
    expect(b.emit).toHaveBeenCalledWith("B2BSendRequested", { toHubDID: SUPPLIER, message: msg });
    expect(msg).toMatchObject({ module: "P2P", fromHub: FARM, toHub: SUPPLIER, vertical: "Farm", transactionId: po.id });
    expect(msg.payload).toEqual({ kind: "PurchaseOrder", purchaseOrder: po });
    expect(() => validateB2BMessage(msg)).not.toThrow(); // passes the P2P layer's own validator
    expect(poStatus(db, po.id)).toBe("pending");
  });

  it("refuses to dispatch twice", () => {
    const { db, po } = setup();
    const b = bus();
    dispatchPurchaseOrder(db, po.id, { bus: b.bus, fromHubDid: FARM, vertical: "Farm" });
    expect(() => dispatchPurchaseOrder(db, po.id, { bus: b.bus, fromHubDid: FARM, vertical: "Farm" })).toThrow(PoNotDispatchable);
    expect(b.emit).toHaveBeenCalledTimes(1);
  });

  it("returns the PO to draft when the bus throws", () => {
    const { db, po } = setup();
    const bus2: B2BCommandBus = { emit: () => { throw new Error("bus down"); } };
    expect(() => dispatchPurchaseOrder(db, po.id, { bus: bus2, fromHubDid: FARM, vertical: "Farm" })).toThrow("bus down");
    expect(poStatus(db, po.id)).toBe("draft");
  });

  it("throws PoNotFound for an unknown PO", () => {
    const { db } = setup();
    expect(() => dispatchPurchaseOrder(db, randomUUID(), { bus: bus().bus, fromHubDid: FARM, vertical: "Farm" })).toThrow(PoNotFound);
  });

  it("buildPoDispatchMessage rejects a non-draft PO", () => {
    const { po } = setup();
    expect(() => buildPoDispatchMessage({ ...po, status: "pending" }, { fromHubDid: FARM, vertical: "Farm", now: NOW })).toThrow(PoNotDispatchable);
  });
});

describe("createGRN / receiveGoods", () => {
  const dispatched = () => {
    const s = setup();
    dispatchPurchaseOrder(s.db, s.po.id, { bus: { emit: () => {} }, fromHubDid: FARM, vertical: "Farm", now: NOW });
    return s;
  };

  it("a valid receipt moves stock, stores the GRN and carries the lot id", () => {
    const { db, po } = dispatched();
    const lotId = randomUUID();
    const input = grnInput(po.id, [[L1, 10, lotId], [L2, 4]]);
    const r = receiveGoods(db, input, { newId: randomUUID, now: NOW });

    expect(stock(db, "SEED")).toBe(10);
    expect(stock(db, "TWINE")).toBe(4);
    expect(r.inventoryTransactionIds).toHaveLength(2);
    const tx = db.select().from(inventoryTransactions).where(eq(inventoryTransactions.inventoryId, "inv-SEED")).get()!;
    expect(tx).toMatchObject({ kind: "receipt", reason: "purchase", qty: 10, lotId, sourceRef: input.id, actorDid: FARM });
    expect(db.select().from(grns).all()).toHaveLength(1);
    expect(db.select().from(grnLines).all()).toHaveLength(2);
    expect(db.select().from(crdtChanges).all()).toHaveLength(2); // one CRDT change per transaction
    expect(r.poStatus).toBe("received");
    expect(poStatus(db, po.id)).toBe("received");
  });

  it("partial receipts accumulate; the PO is received only when complete", () => {
    const { db, po } = dispatched();
    expect(receiveGoods(db, grnInput(po.id, [[L1, 6]]), { newId: randomUUID }).poStatus).toBe("pending");
    expect(receiveGoods(db, grnInput(po.id, [[L1, 4], [L2, 1]]), { newId: randomUUID }).poStatus).toBe("pending");
    expect(receiveGoods(db, grnInput(po.id, [[L2, 3]]), { newId: randomUUID }).poStatus).toBe("received");
    expect(stock(db, "SEED")).toBe(10);
    expect(stock(db, "TWINE")).toBe(4);
  });

  it("rejects over-receipt across GRNs and stores nothing", () => {
    const { db, po } = dispatched();
    receiveGoods(db, grnInput(po.id, [[L1, 8]]), { newId: randomUUID });
    expect(() => receiveGoods(db, grnInput(po.id, [[L1, 3]]), { newId: randomUUID })).toThrow(/exceeds ordered/);
    expect(stock(db, "SEED")).toBe(8);
    expect(db.select().from(grns).all()).toHaveLength(1);
  });

  it("rejects receipts for a draft PO, an unknown line, and another PO", () => {
    const { db, po } = setup(); // still draft
    expect(() => receiveGoods(db, grnInput(po.id, [[L1, 1]]), { newId: randomUUID })).toThrow(/pending or acknowledged/);
    const live = dispatched();
    expect(() => receiveGoods(live.db, grnInput(live.po.id, [[randomUUID(), 1]]), { newId: randomUUID })).toThrow(/not on the PO/);
    expect(() => receiveGoods(live.db, grnInput(randomUUID(), [[L1, 1]]), { newId: randomUUID })).toThrow(PoNotFound);
    expect(stock(live.db, "SEED")).toBe(0);
  });

  it("rejects a malformed GRN with every problem listed", () => {
    const { db, po } = dispatched();
    let err: unknown;
    try { receiveGoods(db, { poId: po.id, lines: [] }, { newId: randomUUID }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(InvalidGoodsReceipt);
    expect((err as InvalidGoodsReceipt).reasons.length).toBeGreaterThan(1);
    expect(() => receiveGoods(db, null, { newId: randomUUID })).toThrow(PoNotFound);
  });

  it("fails and stores nothing when the SKU has no inventory item", () => {
    const s = setup({ skipItem: "TWINE" });
    dispatchPurchaseOrder(s.db, s.po.id, { bus: { emit: () => {} }, fromHubDid: FARM, vertical: "Farm" });
    expect(() => receiveGoods(s.db, grnInput(s.po.id, [[L1, 1], [L2, 1]]), { newId: randomUUID })).toThrow(MissingInventoryItem);
    expect(stock(s.db, "SEED")).toBe(0);
    expect(s.db.select().from(grns).all()).toHaveLength(0);
  });

  it("rule helpers: validateGoodsReceipt rejects a GRN for a different PO; isFullyReceived", () => {
    const { po } = setup();
    const pending = { ...po, status: "pending" as const };
    expect(() => validateGoodsReceipt(pending, {}, grnInput(randomUUID(), [[L1, 1]]))).toThrow(/not /);
    expect(isFullyReceived(po, { [L1]: 10, [L2]: 4 })).toBe(true);
    expect(isFullyReceived(po, { [L1]: 10 })).toBe(false);
  });
});

describe("matchInvoice / recordInvoice (three-way match)", () => {
  const received = () => {
    const s = setup();
    dispatchPurchaseOrder(s.db, s.po.id, { bus: { emit: () => {} }, fromHubDid: FARM, vertical: "Farm", now: NOW });
    receiveGoods(s.db, grnInput(s.po.id, [[L1, 10], [L2, 4]]), { newId: randomUUID, now: NOW });
    return s;
  };
  const tol = { quantityPct: 0.02, pricePct: 0.02 };

  it("an exact invoice matches cleanly and marks the PO invoiced", () => {
    const { db, po } = received();
    const r = recordInvoice(db, invoiceInput(po.id, [[L1, 10, 2_500], [L2, 4, 500]]), { tolerance: STRICT_TOLERANCE, newId: randomUUID, now: NOW });
    expect(r).toMatchObject({ matched: true, exceptions: [], poStatus: "invoiced" });
    expect(poStatus(db, po.id)).toBe("invoiced");
    expect(db.select().from(matchExceptions).all()).toHaveLength(0);
  });

  it("an invoice within tolerance matches cleanly", () => {
    const { db, po } = received();
    // price +1% (2525 vs 2500), quantity equal; both inside 2%
    const r = recordInvoice(db, invoiceInput(po.id, [[L1, 10, 2_525], [L2, 4, 505]]), { tolerance: tol, newId: randomUUID });
    expect(r.matched).toBe(true);
    expect(r.poStatus).toBe("invoiced");
  });

  it("a price outside tolerance creates a price exception and leaves the PO received", () => {
    const { db, po } = received();
    const inv = invoiceInput(po.id, [[L1, 10, 2_900], [L2, 4, 500]]); // +16%
    const r = recordInvoice(db, inv, { tolerance: tol, newId: randomUUID, now: NOW });
    expect(r.matched).toBe(false);
    expect(r.exceptions).toHaveLength(1);
    expect(r.exceptions[0]).toMatchObject({ field: "price", poLineId: L1, poValue: 2_500, grnValue: 2_500, invoiceValue: 2_900, status: "open" });
    expect(r.poStatus).toBe("received");
    const row = db.select().from(matchExceptions).get()!;
    expect(row).toMatchObject({ invoiceId: inv.id, poId: po.id, field: "price", status: "open", resolvedAt: null });
  });

  it("billing for more than was received creates a quantity exception", () => {
    const { db, po } = received();
    const r = recordInvoice(db, invoiceInput(po.id, [[L1, 12, 2_500], [L2, 4, 500]]), { tolerance: tol, newId: randomUUID });
    expect(r.exceptions).toHaveLength(1);
    expect(r.exceptions[0]).toMatchObject({ field: "quantity", poValue: 10, grnValue: 10, invoiceValue: 12 });
  });

  it("reports both a quantity and a price exception on the same line", () => {
    const { db, po } = received();
    const r = recordInvoice(db, invoiceInput(po.id, [[L1, 12, 3_000]]), { tolerance: tol, newId: randomUUID });
    expect(r.exceptions.map((e) => e.field).sort()).toEqual(["price", "quantity"]);
  });

  it("billing a line that was never received is a quantity exception (received 0)", () => {
    const s = setup();
    dispatchPurchaseOrder(s.db, s.po.id, { bus: { emit: () => {} }, fromHubDid: FARM, vertical: "Farm" });
    receiveGoods(s.db, grnInput(s.po.id, [[L1, 10]]), { newId: randomUUID });
    const r = recordInvoice(s.db, invoiceInput(s.po.id, [[L2, 4, 500]]), { tolerance: tol, newId: randomUUID });
    expect(r.exceptions[0]).toMatchObject({ field: "quantity", grnValue: 0, invoiceValue: 4 });
  });

  it("strict tolerance flags any difference; a partial invoice is clean but does not invoice a partly received PO", () => {
    const { db, po } = received();
    expect(recordInvoice(db, invoiceInput(po.id, [[L1, 10, 2_501]]), { tolerance: STRICT_TOLERANCE, newId: randomUUID }).matched).toBe(false);
    const s = setup();
    dispatchPurchaseOrder(s.db, s.po.id, { bus: { emit: () => {} }, fromHubDid: FARM, vertical: "Farm" });
    receiveGoods(s.db, grnInput(s.po.id, [[L1, 5]]), { newId: randomUUID });
    const r = recordInvoice(s.db, invoiceInput(s.po.id, [[L1, 5, 2_500]]), { tolerance: STRICT_TOLERANCE, newId: randomUUID });
    expect(r).toMatchObject({ matched: true, poStatus: "pending" });
  });

  it("uses the latest GRN id on exceptions when there are several", () => {
    const s = setup();
    dispatchPurchaseOrder(s.db, s.po.id, { bus: { emit: () => {} }, fromHubDid: FARM, vertical: "Farm" });
    const g1 = grnInput(s.po.id, [[L1, 5]]);
    const g2 = { ...grnInput(s.po.id, [[L1, 5], [L2, 4]]), receivedAt: "2026-12-07T08:00:00.000Z" };
    receiveGoods(s.db, g1, { newId: randomUUID });
    receiveGoods(s.db, g2, { newId: randomUUID });
    const r = recordInvoice(s.db, invoiceInput(s.po.id, [[L1, 10, 9_999]]), { tolerance: tol, newId: randomUUID });
    expect(r.exceptions[0]!.grnId).toBe(g2.id);
    expect(s.db.select().from(grns).all()).toHaveLength(2);
  });

  it("holds an invoice when nothing has been received, storing nothing", () => {
    const { db, po } = setup();
    expect(() => recordInvoice(db, invoiceInput(po.id, [[L1, 1, 2_500]]), { tolerance: tol, newId: randomUUID })).toThrow(NoGoodsReceipt);
    expect(db.select().from(supplierInvoices).all()).toHaveLength(0);
  });

  it("rejects invalid invoices and stores nothing", () => {
    const { db, po } = received();
    const bad = (inv: unknown) => expect(() => recordInvoice(db, inv, { tolerance: tol, newId: randomUUID })).toThrow(InvalidInvoice);
    bad(invoiceInput(randomUUID(), [[L1, 1, 1]], { poId: po.id, currency: "USD" }));
    bad(invoiceInput(po.id, [[L1, 1, 1]], { supplierDid: FARM }));
    bad(invoiceInput(po.id, [[randomUUID(), 1, 1]]));
    bad(invoiceInput(po.id, [[L1, 1, 1]], { totalMinor: 999 })); // schema: total mismatch
    expect(db.select().from(supplierInvoices).all()).toHaveLength(0);
  });

  it("rejects an invoice for another PO and a duplicate invoice number", () => {
    const { db, po } = received();
    const other = invoiceInput(po.id, [[L1, 10, 2_500]]);
    expect(() => matchInvoice(po, [], { ...other, poId: randomUUID() }, tol, { newId: randomUUID, now: NOW })).toThrow(InvalidInvoice);
    recordInvoice(db, { ...other, invoiceNumber: "DUP-1" }, { tolerance: tol, newId: randomUUID });
    expect(() => recordInvoice(db, { ...invoiceInput(po.id, [[L1, 1, 2_500]]), invoiceNumber: "DUP-1" }, { tolerance: tol, newId: randomUUID })).toThrow();
    expect(db.select().from(supplierInvoices).all()).toHaveLength(1);
  });

  it("rejects negative or non-finite tolerances", () => {
    const { po } = setup();
    for (const bad of [-0.1, Number.NaN, Infinity]) {
      expect(() => matchInvoice(po, [], {}, { quantityPct: bad, pricePct: 0 }, { newId: randomUUID, now: NOW })).toThrow(RangeError);
      expect(() => matchInvoice(po, [], {}, { quantityPct: 0, pricePct: bad }, { newId: randomUUID, now: NOW })).toThrow(RangeError);
    }
  });

  it("loadPurchaseOrder round-trips the saved PO", () => {
    const { db, po } = setup();
    expect(loadPurchaseOrder(db, po.id)).toEqual(po);
  });
});

describe("P2P high findings: cumulative invoicing, PO settle, PO status", () => {
  const strict = { tolerance: STRICT_TOLERANCE, newId: randomUUID, now: NOW };
  const dispatched = () => {
    const s = setup();
    dispatchPurchaseOrder(s.db, s.po.id, { bus: { emit: () => {} }, fromHubDid: FARM, vertical: "Farm", now: NOW });
    return s;
  };
  const receive = (s: ReturnType<typeof setup>, lines: Array<[string, number]>) =>
    receiveGoods(s.db, grnInput(s.po.id, lines), { newId: randomUUID, now: NOW });

  it("two invoices cannot both bill the same received quantity", () => {
    const s = dispatched();
    receive(s, [[L1, 10]]);
    expect(recordInvoice(s.db, invoiceInput(s.po.id, [[L1, 10, 2_500]]), strict)).toMatchObject({ matched: true });
    const second = recordInvoice(s.db, invoiceInput(s.po.id, [[L1, 10, 2_500]]), strict);
    expect(second.matched).toBe(false);
    expect(second.exceptions[0]).toMatchObject({ field: "quantity", grnValue: 0, invoiceValue: 10 });
  });

  it("a part-billed invoice for part of the received quantity matches; the rest can be billed once", () => {
    const s = dispatched();
    receive(s, [[L1, 10]]);
    expect(recordInvoice(s.db, invoiceInput(s.po.id, [[L1, 5, 2_500]]), strict)).toMatchObject({ matched: true, exceptions: [] });
    expect(recordInvoice(s.db, invoiceInput(s.po.id, [[L1, 5, 2_500]]), strict)).toMatchObject({ matched: true, exceptions: [] });
    const over = recordInvoice(s.db, invoiceInput(s.po.id, [[L1, 1, 2_500]]), strict);
    expect(over.exceptions[0]).toMatchObject({ field: "quantity", grnValue: 0, invoiceValue: 1 });
  });

  it("a clean second invoice does not make the PO invoiced while an earlier exception is open", () => {
    const { db, po } = (() => { const s = dispatched(); receive(s, [[L1, 10], [L2, 4]]); return s; })();
    const first = recordInvoice(db, invoiceInput(po.id, [[L1, 10, 2_900]]), strict);
    expect(first.exceptions).toHaveLength(1);
    const second = recordInvoice(db, invoiceInput(po.id, [[L2, 4, 500]]), strict);
    expect(second).toMatchObject({ matched: true, poStatus: "received" });
    expect(poStatus(db, po.id)).toBe("received");
    expect(resolveMatchException(db, first.exceptions[0]!.id).poStatus).toBe("invoiced");
  });

  it("the last receipt after a clean invoice moves the PO to invoiced", () => {
    const s = dispatched();
    receive(s, [[L1, 10]]);
    expect(recordInvoice(s.db, invoiceInput(s.po.id, [[L1, 10, 2_500]]), strict).poStatus).toBe("pending");
    expect(receive(s, [[L2, 4]]).poStatus).toBe("invoiced");
    expect(poStatus(s.db, s.po.id)).toBe("invoiced");
  });

  it("an exception resolved before the last receipt still ends in invoiced", () => {
    const s = dispatched();
    receive(s, [[L1, 10]]);
    const inv = recordInvoice(s.db, invoiceInput(s.po.id, [[L1, 10, 2_900]]), strict);
    expect(resolveMatchException(s.db, inv.exceptions[0]!.id).poStatus).toBe("pending");
    expect(receive(s, [[L2, 4]]).poStatus).toBe("invoiced");
  });

  it("a last receipt stays received while an exception is still open", () => {
    const s = dispatched();
    receive(s, [[L1, 10]]);
    recordInvoice(s.db, invoiceInput(s.po.id, [[L1, 10, 2_900]]), strict);
    expect(receive(s, [[L2, 4]]).poStatus).toBe("received");
  });

  it("rejects an invoice on a draft, cancelled, paid or invoiced PO and stores nothing", () => {
    for (const status of ["draft", "cancelled", "paid", "invoiced"]) {
      const s = dispatched();
      receive(s, [[L1, 10], [L2, 4]]);
      s.db.update(purchaseOrders).set({ status }).where(eq(purchaseOrders.id, s.po.id)).run();
      const call = () => recordInvoice(s.db, invoiceInput(s.po.id, [[L1, 1, 2_500]]), strict);
      expect(call).toThrow(InvalidPoStatus);
      expect(call).toThrow(InvalidInvoice);
      expect(s.db.select().from(supplierInvoices).all()).toHaveLength(0);
    }
  });

  it("invoicedByLine sums other invoices of the PO and skips the given one", () => {
    const line = (poLineId: string, quantity: number) => ({ id: randomUUID(), poLineId, quantity, unitPriceMinor: 1 });
    const a = { id: "a", poId: "p", lines: [line(L1, 3)] };
    const b = { id: "b", poId: "p", lines: [line(L1, 2), line(L2, 1)] };
    const other = { id: "c", poId: "q", lines: [line(L1, 9)] };
    expect(invoicedByLine("p", [a, b, other])).toEqual({ [L1]: 5, [L2]: 1 });
    expect(invoicedByLine("p", [a, b, other], "a")).toEqual({ [L1]: 2, [L2]: 1 });
  });
});

void ids;
