/**
 * Procure-to-Pay workflow service — TASK-ERP-031.
 * Thin persistence and bus layer around the pure rules in rules.ts.
 *
 * Each operation is atomic: a goods receipt, its inventory movements and the PO
 * status change commit together, or none of them do.
 */

import { and, eq, inArray } from "drizzle-orm";
import type { B2BTransaction } from "@sapps/shared-schemas";
import type { ErpDb } from "../db/client.js";
import {
  grnLines, grns, inventory, matchExceptions, purchaseOrderLines, purchaseOrders,
  supplierInvoiceLines, supplierInvoices,
} from "../db/schema.js";
import { applyInventoryTransactionsInTx, type Tx } from "../plan-to-inventory/service.js";
import { sendInvoiceDispute, type DisputeSendDeps } from "./disputes.js";
import {
  PurchaseOrderSchema, SupplierInvoiceSchema,
  type GoodsReceiptNote, type MatchException, type PurchaseOrder,
} from "./schemas.js";
import {
  buildPoDispatchMessage, goodsReceiptToTransactions, invoicedByLine, isFullyReceived, matchInvoice,
  validateGoodsReceipt, RECEIVABLE_STATUSES, type MatchTolerance,
} from "./rules.js";

type Conn = ErpDb | Tx;

export class PoNotFound extends Error {
  constructor(public readonly poId: string) {
    super(`PoNotFound: ${poId}`);
    this.name = "PoNotFound";
  }
}

export class PoStatusConflict extends Error {
  constructor(public readonly poId: string, detail: string) {
    super(`PoStatusConflict: PO ${poId} ${detail}`);
    this.name = "PoStatusConflict";
  }
}

// ── Load / save ──────────────────────────────────────────────────────────────

export function loadPurchaseOrder(db: Conn, poId: string): PurchaseOrder {
  const po = db.select().from(purchaseOrders).where(eq(purchaseOrders.id, poId)).get();
  if (!po) throw new PoNotFound(poId);
  const lines = db.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.poId, poId)).all();
  return PurchaseOrderSchema.parse({
    id: po.id, hubId: po.hubId, supplierDid: po.supplierDid, status: po.status, currency: po.currency,
    totalMinor: po.totalMinor, createdAt: po.createdAt, updatedAt: po.updatedAt,
    lines: lines.map((l) => ({
      id: l.id, sku: l.sku, description: l.description, quantity: l.quantity,
      unitPriceMinor: l.unitPriceMinor, lineTotalMinor: l.lineTotal,
    })),
  });
}

/** Validate and store a PO with its lines. */
export function savePurchaseOrder(db: ErpDb, input: unknown): PurchaseOrder {
  const po = PurchaseOrderSchema.parse(input);
  db.transaction((tx) => {
    tx.insert(purchaseOrders)
      .values({
        id: po.id, hubId: po.hubId, supplierDid: po.supplierDid, status: po.status,
        totalMinor: po.totalMinor, currency: po.currency, createdAt: po.createdAt, updatedAt: po.updatedAt,
      })
      .run();
    for (const l of po.lines) {
      tx.insert(purchaseOrderLines)
        .values({
          id: l.id, poId: po.id, sku: l.sku, description: l.description, quantity: l.quantity,
          unitPriceMinor: l.unitPriceMinor, lineTotal: l.lineTotalMinor,
        })
        .run();
    }
  });
  return po;
}

function loadGrns(db: Conn, poId: string): GoodsReceiptNote[] {
  const heads = db.select().from(grns).where(eq(grns.poId, poId)).all();
  if (heads.length === 0) return [];
  const lines = db.select().from(grnLines).where(inArray(grnLines.grnId, heads.map((h) => h.id))).all();
  return heads.map((h) => ({
    id: h.id, poId: h.poId, receivedBy: h.receivedBy, receivedAt: h.receivedAt,
    ...(h.notes !== null ? { notes: h.notes } : {}),
    lines: lines
      .filter((l) => l.grnId === h.id)
      .map((l) => ({ id: l.id, poLineId: l.poLineId, received: l.received, ...(l.lotId ? { lotId: l.lotId } : {}) })),
  }));
}

function receivedByLine(list: readonly GoodsReceiptNote[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const g of list) for (const l of g.lines) out[l.poLineId] = (out[l.poLineId] ?? 0) + l.received;
  return out;
}

function setStatus(db: Conn, poId: string, from: readonly string[], to: string, at: string): boolean {
  return (
    db.update(purchaseOrders)
      .set({ status: to, updatedAt: at })
      .where(and(eq(purchaseOrders.id, poId), inArray(purchaseOrders.status, [...from])))
      .run().changes === 1
  );
}

/**
 * The one rule for `received` -> `invoiced`: the PO is fully received, has at least one invoice and
 * no exception on any of its invoices is open or disputed. Run after every receipt, invoice and
 * exception resolution, so the order of those events does not matter. Returns the PO status.
 */
function settlePoStatus(tx: Tx, poId: string, at: string): string {
  const po = loadPurchaseOrder(tx, poId);
  if (po.status !== "received" || !isFullyReceived(po, receivedByLine(loadGrns(tx, poId)))) return po.status;
  const blocked = tx.select({ id: matchExceptions.id }).from(matchExceptions)
    .where(and(eq(matchExceptions.poId, poId), inArray(matchExceptions.status, ["open", "disputed"]))).get();
  const invoiced = tx.select({ id: supplierInvoices.id }).from(supplierInvoices).where(eq(supplierInvoices.poId, poId)).get();
  return !blocked && invoiced && setStatus(tx, poId, ["received"], "invoiced", at) ? "invoiced" : po.status;
}

// ── dispatchPO ───────────────────────────────────────────────────────────────

/** Command the P2P layer to deliver a B2B message. The ERP never touches transport. */
export interface B2BCommandBus {
  emit(event: "B2BSendRequested", payload: { toHubDID: string; message: B2BTransaction }): void;
}

export type DispatchDeps = {
  bus: B2BCommandBus;
  fromHubDid: string;
  vertical: B2BTransaction["vertical"];
  now?: Date;
};

/**
 * draft -> pending, then emit the PO as a B2B message. If emitting fails the PO
 * goes back to draft and the error is rethrown. Returns the message.
 */
export function dispatchPurchaseOrder(db: ErpDb, poId: string, deps: DispatchDeps): B2BTransaction {
  const now = deps.now ?? new Date();
  const po = loadPurchaseOrder(db, poId);
  const message = buildPoDispatchMessage(po, { fromHubDid: deps.fromHubDid, vertical: deps.vertical, now });

  if (!setStatus(db, poId, ["draft"], "pending", now.toISOString())) {
    throw new PoStatusConflict(poId, "changed status during dispatch");
  }
  try {
    deps.bus.emit("B2BSendRequested", { toHubDID: po.supplierDid, message });
  } catch (err) {
    setStatus(db, poId, ["pending"], "draft", now.toISOString());
    throw err;
  }
  return message;
}

// ── createGRN ────────────────────────────────────────────────────────────────

export type ReceiveDeps = { newId: () => string; now?: Date };

/**
 * Validate and store a goods receipt, move the received quantities into stock,
 * and mark the PO `received` once every line is complete. All-or-nothing.
 */
export function receiveGoods(
  db: ErpDb,
  grnInput: unknown,
  deps: ReceiveDeps
): { grn: GoodsReceiptNote; inventoryTransactionIds: string[]; poStatus: string } {
  const now = deps.now ?? new Date();
  const poId = (grnInput as { poId?: unknown } | null)?.poId;

  return db.transaction((tx) => {
    const po = loadPurchaseOrder(tx, typeof poId === "string" ? poId : "");
    const earlier = loadGrns(tx, po.id);
    const prior = receivedByLine(earlier);
    const grn = validateGoodsReceipt(po, prior, grnInput);

    const skus = [...new Set(po.lines.map((l) => l.sku))];
    const items = tx.select({ id: inventory.id, sku: inventory.sku }).from(inventory)
      .where(and(eq(inventory.hubId, po.hubId), inArray(inventory.sku, skus))).all();
    const inventoryIdBySku = Object.fromEntries(items.map((i) => [i.sku, i.id]));

    const txs = goodsReceiptToTransactions(po, grn, inventoryIdBySku, { newId: deps.newId });

    tx.insert(grns)
      .values({ id: grn.id, poId: po.id, receivedBy: grn.receivedBy, receivedAt: grn.receivedAt, notes: grn.notes ?? null })
      .run();
    for (const l of grn.lines) {
      tx.insert(grnLines).values({ id: l.id, grnId: grn.id, poLineId: l.poLineId, received: l.received, lotId: l.lotId ?? null }).run();
    }
    applyInventoryTransactionsInTx(tx, txs, { now });

    let status = po.status as string;
    if (isFullyReceived(po, receivedByLine([...earlier, grn]))) {
      if (!setStatus(tx, po.id, RECEIVABLE_STATUSES, "received", now.toISOString())) {
        throw new PoStatusConflict(po.id, "changed status during receipt");
      }
      status = settlePoStatus(tx, po.id, now.toISOString());
    }
    return { grn, inventoryTransactionIds: txs.map((t) => t.id), poStatus: status };
  });
}

// ── matchInvoice ─────────────────────────────────────────────────────────────

export type InvoiceDeps = { tolerance: MatchTolerance; newId: () => string; now?: Date };

/**
 * Store a supplier invoice and three-way match it. Differences beyond the
 * tolerance are stored as open exceptions. A clean match on a fully received PO
 * marks it `invoiced`. Throws (and stores nothing) for an invalid invoice or when
 * no goods have been received yet.
 */
export function recordInvoice(
  db: ErpDb,
  invoiceInput: unknown,
  deps: InvoiceDeps
): { matched: boolean; exceptions: MatchException[]; poStatus: string } {
  const now = deps.now ?? new Date();
  const poId = (invoiceInput as { poId?: unknown } | null)?.poId;

  return db.transaction((tx) => {
    const po = loadPurchaseOrder(tx, typeof poId === "string" ? poId : "");
    const priorInvoices = tx.select().from(supplierInvoices).where(eq(supplierInvoices.poId, po.id)).all();
    const priorLines = priorInvoices.length === 0 ? [] : tx.select().from(supplierInvoiceLines)
      .where(inArray(supplierInvoiceLines.invoiceId, priorInvoices.map((i) => i.id))).all();
    const prior = invoicedByLine(po.id, priorInvoices.map((i) => ({
      id: i.id, poId: i.poId, lines: priorLines.filter((l) => l.invoiceId === i.id),
    })));
    const result = matchInvoice(po, loadGrns(tx, po.id), invoiceInput, deps.tolerance, { newId: deps.newId, now }, prior);
    const inv = SupplierInvoiceSchema.parse(invoiceInput);

    tx.insert(supplierInvoices)
      .values({
        id: inv.id, poId: inv.poId, supplierDid: inv.supplierDid, invoiceNumber: inv.invoiceNumber,
        currency: inv.currency, totalMinor: inv.totalMinor, issuedAt: inv.issuedAt, createdAt: inv.createdAt,
      })
      .run();
    for (const l of inv.lines) {
      tx.insert(supplierInvoiceLines)
        .values({ id: l.id, invoiceId: inv.id, poLineId: l.poLineId, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor })
        .run();
    }
    for (const e of result.exceptions) {
      tx.insert(matchExceptions)
        .values({
          id: e.id, poId: e.poId, grnId: e.grnId, invoiceId: e.invoiceId, poLineId: e.poLineId, field: e.field,
          poValue: e.poValue, grnValue: e.grnValue, invoiceValue: e.invoiceValue, status: e.status,
          createdAt: e.createdAt, resolvedAt: null,
        })
        .run();
    }

    return { matched: result.matched, exceptions: result.exceptions, poStatus: settlePoStatus(tx, po.id, now.toISOString()) };
  });
}

// ── resolveMatchException ────────────────────────────────────────────────────

export class MatchExceptionNotFound extends Error {
  constructor(public readonly exceptionId: string) {
    super(`MatchExceptionNotFound: ${exceptionId}`);
    this.name = "MatchExceptionNotFound";
  }
}

/** The exception was already decided: resolved or disputed. */
export class MatchExceptionAlreadyResolved extends Error {
  constructor(public readonly exceptionId: string) {
    super(`MatchExceptionAlreadyResolved: ${exceptionId} was already decided`);
    this.name = "MatchExceptionAlreadyResolved";
  }
}

/** open -> `to`, stamped now; throws when the exception is unknown or already decided. */
function decide(tx: Tx, exceptionId: string, to: "resolved" | "disputed", at: string): { poId: string } {
  const e = tx.select({ poId: matchExceptions.poId }).from(matchExceptions).where(eq(matchExceptions.id, exceptionId)).get();
  if (!e) throw new MatchExceptionNotFound(exceptionId);
  const done = tx.update(matchExceptions).set({ status: to, resolvedAt: at })
    .where(and(eq(matchExceptions.id, exceptionId), eq(matchExceptions.status, "open"))).run().changes === 1;
  if (!done) throw new MatchExceptionAlreadyResolved(exceptionId);
  return e;
}

/**
 * A person keeps this Hub's own figures (the PO price, the received quantity): open -> disputed.
 * The invoice is not accepted, so the PO does not become `invoiced` and stays unpaid until the
 * supplier sends a corrected invoice. With `notify`, the supplier Hub is told (an InvoiceDispute,
 * see disputes.ts) after the decision is stored; the P2P layer queues it while the supplier is away.
 */
export function disputeMatchException(
  db: ErpDb,
  exceptionId: string,
  deps: { now?: Date; notify?: DisputeSendDeps } = {}
): { exceptionId: string; poId: string; poStatus: string } {
  const at = (deps.now ?? new Date()).toISOString();
  const result = db.transaction((tx) => {
    const { poId } = decide(tx, exceptionId, "disputed", at);
    const po = tx.select({ status: purchaseOrders.status }).from(purchaseOrders).where(eq(purchaseOrders.id, poId)).get()!;
    return { exceptionId, poId, poStatus: po.status };
  });
  // The message is stamped when it is sent (notify.now or the clock); the decision time travels in the payload.
  if (deps.notify) sendInvoiceDispute(db, exceptionId, deps.notify);
  return result;
}

/**
 * A person accepts an invoice difference: open -> resolved. When no exception on the PO is left
 * open or disputed and the PO is fully received and invoiced, the PO becomes `invoiced` (as a clean
 * match would have made it). All-or-nothing.
 */
export function resolveMatchException(
  db: ErpDb,
  exceptionId: string,
  deps: { now?: Date } = {}
): { exceptionId: string; poId: string; poStatus: string } {
  const at = (deps.now ?? new Date()).toISOString();
  return db.transaction((tx) => {
    const { poId } = decide(tx, exceptionId, "resolved", at);
    return { exceptionId, poId, poStatus: settlePoStatus(tx, poId, at) };
  });
}
