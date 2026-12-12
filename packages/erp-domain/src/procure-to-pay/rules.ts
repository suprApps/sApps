/**
 * Procure-to-Pay business rules — TASK-ERP-031.
 *
 * Pure: no I/O, no clock, no random source. Ids and timestamps are passed in.
 */

import type { B2BTransaction } from "@sapps/shared-schemas";
import type { InventoryTransaction } from "../plan-to-inventory/schemas.js";
import {
  GoodsReceiptNoteSchema,
  MatchExceptionSchema,
  PurchaseOrderSchema,
  SupplierInvoiceSchema,
  lineTotalMinor,
  type GoodsReceiptNote,
  type MatchException,
  type PurchaseOrder,
  type SupplierInvoice,
} from "./schemas.js";

// ── Errors ────────────────────────────────────────────────────────────────────

export class InvalidGoodsReceipt extends Error {
  constructor(public readonly reasons: string[]) {
    super(`InvalidGoodsReceipt: ${reasons.join("; ")}`);
    this.name = "InvalidGoodsReceipt";
  }
}

export class InvalidInvoice extends Error {
  constructor(public readonly reasons: string[]) {
    super(`InvalidInvoice: ${reasons.join("; ")}`);
    this.name = "InvalidInvoice";
  }
}

/** The PO is not in a state that accepts invoices (only pending, acknowledged or received do). */
export class InvalidPoStatus extends InvalidInvoice {
  constructor(public readonly status: string) {
    super([`PO is '${status}'; invoices are accepted only when it is pending, acknowledged or received`]);
    this.name = "InvalidPoStatus";
  }
}

/** The invoice cannot be matched yet: no goods have been received for the PO. */
export class NoGoodsReceipt extends Error {
  constructor(public readonly poId: string) {
    super(`NoGoodsReceipt: PO ${poId} has no goods receipt to match against`);
    this.name = "NoGoodsReceipt";
  }
}

export class MissingInventoryItem extends Error {
  constructor(public readonly sku: string) {
    super(`MissingInventoryItem: no inventory item for sku '${sku}'`);
    this.name = "MissingInventoryItem";
  }
}

export class PoNotDispatchable extends Error {
  constructor(public readonly poId: string, public readonly status: string) {
    super(`PoNotDispatchable: PO ${poId} is '${status}', expected 'draft'`);
    this.name = "PoNotDispatchable";
  }
}

// ── createPO ─────────────────────────────────────────────────────────────────

export type CreatePoParams = {
  id: string;
  hubId: string;
  supplierDid: string;
  currency: string;
  lines: Array<{ id: string; sku: string; description: string; quantity: number; unitPriceMinor: number }>;
  now: Date;
};

/** Build a validated PO in `draft` status. Line and PO totals are computed. Throws ZodError. */
export function createPO(params: CreatePoParams): PurchaseOrder {
  const lines = params.lines.map((l) => ({ ...l, lineTotalMinor: lineTotalMinor(l.quantity, l.unitPriceMinor) }));
  const ts = params.now.toISOString();
  return PurchaseOrderSchema.parse({
    id: params.id,
    hubId: params.hubId,
    supplierDid: params.supplierDid,
    status: "draft",
    currency: params.currency,
    totalMinor: lines.reduce((s, l) => s + l.lineTotalMinor, 0),
    lines,
    createdAt: ts,
    updatedAt: ts,
  });
}

// ── dispatchPO ───────────────────────────────────────────────────────────────

/**
 * The B2B message that carries a PO to the supplier. The transaction id is the
 * PO id, so a re-send is recognised by the receiver as the same transaction.
 * Only `did:key` identities are supported (the signer key fragment is derived from the DID).
 */
export function buildPoDispatchMessage(
  po: PurchaseOrder,
  ctx: { fromHubDid: string; vertical: B2BTransaction["vertical"]; now: Date }
): B2BTransaction {
  if (po.status !== "draft") throw new PoNotDispatchable(po.id, po.status);
  return {
    "@context": "https://sApps.io/vocab/v1",
    type: "B2BTransaction",
    transactionId: po.id,
    fromHub: ctx.fromHubDid,
    toHub: po.supplierDid,
    vertical: ctx.vertical,
    module: "P2P",
    payload: { kind: "PurchaseOrder", purchaseOrder: po },
    signedBy: `${ctx.fromHubDid}#${ctx.fromHubDid.slice("did:key:".length)}`,
    timestamp: ctx.now.toISOString(),
  };
}

// ── createGRN ────────────────────────────────────────────────────────────────

export const RECEIVABLE_STATUSES = ["pending", "acknowledged"] as const;

/**
 * Validate a goods receipt against its PO. `previouslyReceived` maps PO line id
 * to the quantity already received on earlier GRNs. Over-receipt is rejected.
 * Returns the parsed GRN; throws InvalidGoodsReceipt listing every problem.
 */
export function validateGoodsReceipt(
  po: PurchaseOrder,
  previouslyReceived: Readonly<Record<string, number>>,
  grn: unknown
): GoodsReceiptNote {
  const parsed = GoodsReceiptNoteSchema.safeParse(grn);
  if (!parsed.success) {
    throw new InvalidGoodsReceipt(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  }
  const g = parsed.data;
  const reasons: string[] = [];

  if (g.poId !== po.id) reasons.push(`GRN is for PO ${g.poId}, not ${po.id}`);
  if (!(RECEIVABLE_STATUSES as readonly string[]).includes(po.status)) {
    reasons.push(`PO is '${po.status}'; goods can be received only when it is pending or acknowledged`);
  }

  const lineById = new Map(po.lines.map((l) => [l.id, l]));
  for (const l of g.lines) {
    const poLine = lineById.get(l.poLineId);
    if (!poLine) {
      reasons.push(`line ${l.poLineId} is not on the PO`);
      continue;
    }
    const total = (previouslyReceived[l.poLineId] ?? 0) + l.received;
    if (total > poLine.quantity) {
      reasons.push(`line ${l.poLineId}: receiving ${total} exceeds ordered ${poLine.quantity}`);
    }
  }

  if (reasons.length > 0) throw new InvalidGoodsReceipt(reasons);
  return g;
}

/** True when every PO line has been received in full. */
export function isFullyReceived(po: PurchaseOrder, received: Readonly<Record<string, number>>): boolean {
  return po.lines.every((l) => (received[l.id] ?? 0) >= l.quantity);
}

/** One `receipt` inventory transaction per GRN line, carrying the lot id. */
export function goodsReceiptToTransactions(
  po: PurchaseOrder,
  grn: GoodsReceiptNote,
  inventoryIdBySku: Readonly<Record<string, string>>,
  ctx: { newId: () => string }
): InventoryTransaction[] {
  const lineById = new Map(po.lines.map((l) => [l.id, l]));
  return grn.lines.map((l) => {
    const sku = lineById.get(l.poLineId)!.sku; // validated by validateGoodsReceipt
    const inventoryId = inventoryIdBySku[sku];
    if (inventoryId === undefined) throw new MissingInventoryItem(sku);
    return {
      id: ctx.newId(),
      inventoryId,
      kind: "receipt",
      reason: "purchase",
      qty: l.received,
      ...(l.lotId ? { lotId: l.lotId } : {}),
      sourceRef: grn.id,
      actorDid: grn.receivedBy,
      createdAt: grn.receivedAt,
    };
  });
}

// ── matchInvoice ─────────────────────────────────────────────────────────────

/** Allowed relative difference, e.g. 0.02 = 2%. Zero means exact. */
export type MatchTolerance = { quantityPct: number; pricePct: number };

/** Strict: any difference is an exception. */
export const STRICT_TOLERANCE: MatchTolerance = { quantityPct: 0, pricePct: 0 };

export type MatchResult = { matched: boolean; exceptions: MatchException[] };

/** PO statuses that accept an invoice. */
export const INVOICEABLE_STATUSES = ["pending", "acknowledged", "received"] as const;

/** Quantity already billed per PO line on the invoices of this PO (the invoice `except` is skipped). */
export function invoicedByLine(
  poId: string,
  invoices: readonly Pick<SupplierInvoice, "id" | "poId" | "lines">[],
  except?: string
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of invoices) {
    if (i.poId !== poId || i.id === except) continue;
    for (const l of i.lines) out[l.poLineId] = (out[l.poLineId] ?? 0) + l.quantity;
  }
  return out;
}

const outside = (actual: number, expected: number, pct: number): boolean =>
  Math.abs(actual - expected) > Math.abs(expected) * pct + 1e-9;

/**
 * Three-way match of a supplier invoice against the PO and its goods receipts.
 *
 *  - quantity: invoice quantity vs total received for that line (PO value = ordered).
 *  - price:    invoice unit price vs PO unit price (the GRN carries no price, so
 *              the GRN value equals the PO value).
 * A difference beyond the tolerance creates one open MatchException per line and
 * field; the exception's grnId is the latest GRN. Structural problems (wrong PO,
 * currency, unknown line) throw InvalidInvoice; no GRN at all throws NoGoodsReceipt.
 */
export function matchInvoice(
  po: PurchaseOrder,
  grns: readonly GoodsReceiptNote[],
  invoice: unknown,
  tolerance: MatchTolerance,
  ctx: { newId: () => string; now: Date },
  /** PO line id to quantity already billed on earlier invoices. The quantity check is cumulative:
   *  only billing beyond the unbilled received quantity is an exception; billing less is a part-bill. */
  priorInvoiced: Readonly<Record<string, number>> = {}
): MatchResult {
  for (const pct of [tolerance.quantityPct, tolerance.pricePct]) {
    if (!Number.isFinite(pct) || pct < 0) throw new RangeError("match tolerance must be a finite number >= 0");
  }

  const parsed = SupplierInvoiceSchema.safeParse(invoice);
  if (!parsed.success) {
    throw new InvalidInvoice(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  }
  const inv: SupplierInvoice = parsed.data;

  const reasons: string[] = [];
  if (inv.poId !== po.id) reasons.push(`invoice is for PO ${inv.poId}, not ${po.id}`);
  if (inv.currency !== po.currency) reasons.push(`invoice currency ${inv.currency} differs from PO ${po.currency}`);
  if (inv.supplierDid !== po.supplierDid) reasons.push("invoice supplier is not the PO supplier");
  const lineById = new Map(po.lines.map((l) => [l.id, l]));
  for (const l of inv.lines) {
    if (!lineById.has(l.poLineId)) reasons.push(`line ${l.poLineId} is not on the PO`);
  }
  if (reasons.length > 0) throw new InvalidInvoice(reasons);

  if (grns.length === 0) throw new NoGoodsReceipt(po.id);
  if (!(INVOICEABLE_STATUSES as readonly string[]).includes(po.status)) throw new InvalidPoStatus(po.status);
  const latest = [...grns].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id)).at(-1)!;

  const received = new Map<string, number>();
  for (const g of grns) for (const l of g.lines) received.set(l.poLineId, (received.get(l.poLineId) ?? 0) + l.received);

  const exceptions: MatchException[] = [];
  const raise = (poLineId: string, field: "quantity" | "price", poValue: number, grnValue: number, invoiceValue: number) =>
    exceptions.push(
      MatchExceptionSchema.parse({
        id: ctx.newId(), poId: po.id, grnId: latest.id, invoiceId: inv.id, poLineId,
        field, poValue, grnValue, invoiceValue, status: "open", createdAt: ctx.now.toISOString(),
      })
    );

  for (const l of inv.lines) {
    const poLine = lineById.get(l.poLineId)!;
    const got = received.get(l.poLineId) ?? 0;
    const unbilled = Math.max(0, got - (priorInvoiced[l.poLineId] ?? 0));
    if (l.quantity - unbilled > got * tolerance.quantityPct + 1e-9) {
      raise(l.poLineId, "quantity", poLine.quantity, unbilled, l.quantity);
    }
    if (outside(l.unitPriceMinor, poLine.unitPriceMinor, tolerance.pricePct)) {
      raise(l.poLineId, "price", poLine.unitPriceMinor, poLine.unitPriceMinor, l.unitPriceMinor);
    }
  }
  return { matched: exceptions.length === 0, exceptions };
}
