/**
 * Cross-Hub PO exchange — supplier-side receive and buyer-side acknowledgement.
 *
 * Trust model: the bus delivers only messages whose schema and signature were
 * verified by the P2P layer, so `message.fromHub` is the authenticated sender.
 * The payload is still untrusted input and is validated again here. Identity is
 * taken from `fromHub`, never from fields inside the payload.
 *
 *   buyer  --PurchaseOrder-->  supplier   (stored in inbound_purchase_orders)
 *   buyer  <--PurchaseOrderAck--  supplier (PO moves pending -> acknowledged)
 *   buyer  --InvoiceDispute-->  supplier   (stored in inbound_invoice_disputes; see disputes.ts)
 */

import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { B2BTransaction } from "@sapps/shared-schemas";
import type { ErpDb } from "../db/client.js";
import { inboundPurchaseOrderLines, inboundPurchaseOrders, purchaseOrders } from "../db/schema.js";
import type { B2BModuleHandler, InboundB2BMessage } from "../shared/b2bHandler.js";
import { PurchaseOrderSchema, type PurchaseOrder } from "./schemas.js";
import { PoNotFound, PoStatusConflict, type B2BCommandBus } from "./service.js";
import { receiveInvoiceDispute } from "./disputes.js";

// ── Errors ────────────────────────────────────────────────────────────────────

export class InvalidInboundPo extends Error {
  constructor(public readonly reasons: string[]) {
    super(`InvalidInboundPo: ${reasons.join("; ")}`);
    this.name = "InvalidInboundPo";
  }
}

/** A PO with this (buyer, id) was stored before with different content. */
export class ConflictingInboundPo extends Error {
  constructor(public readonly buyerDid: string, public readonly poId: string) {
    super(`ConflictingInboundPo: ${poId} from ${buyerDid} differs from the stored copy`);
    this.name = "ConflictingInboundPo";
  }
}

/** An acknowledgement came from a Hub that is not the PO's supplier. */
export class UnauthorizedAck extends Error {
  constructor(public readonly poId: string, public readonly sender: string) {
    super(`UnauthorizedAck: ${sender} is not the supplier of PO ${poId}`);
    this.name = "UnauthorizedAck";
  }
}

// ── Payloads ─────────────────────────────────────────────────────────────────

export const PoPayloadSchema = z.object({ kind: z.literal("PurchaseOrder"), purchaseOrder: z.unknown() });
export const AckPayloadSchema = z.object({ kind: z.literal("PurchaseOrderAck"), poId: z.string().uuid() });

export function buildPoAckMessage(
  poId: string,
  ctx: { fromHubDid: string; toHubDid: string; vertical: B2BTransaction["vertical"]; transactionId: string; now: Date }
): B2BTransaction {
  return {
    "@context": "https://sApps.io/vocab/v1",
    type: "B2BTransaction",
    transactionId: ctx.transactionId,
    fromHub: ctx.fromHubDid,
    toHub: ctx.toHubDid,
    vertical: ctx.vertical,
    module: "P2P",
    payload: { kind: "PurchaseOrderAck", poId },
    signedBy: `${ctx.fromHubDid}#${ctx.fromHubDid.slice("did:key:".length)}`,
    timestamp: ctx.now.toISOString(),
  };
}

// ── Supplier side ────────────────────────────────────────────────────────────

const canonicalLines = (po: PurchaseOrder) =>
  JSON.stringify(
    [...po.lines]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((l) => [l.id, l.sku, l.description, l.quantity, l.unitPriceMinor, l.lineTotalMinor])
  );

/**
 * Validate and store a PO received from `buyerDid`.
 * Returns `{ duplicate: true }` when the identical PO was already stored.
 * Throws InvalidInboundPo (not addressed to this Hub, malformed, wrong kind) or
 * ConflictingInboundPo (same id, different content). Nothing is stored on failure.
 */
export function receivePurchaseOrder(
  db: ErpDb,
  buyerDid: string,
  payload: unknown,
  ctx: { myDid: string; now?: Date }
): { po: PurchaseOrder; duplicate: boolean } {
  const wrapper = PoPayloadSchema.safeParse(payload);
  if (!wrapper.success) throw new InvalidInboundPo(["payload is not a PurchaseOrder"]);

  const parsed = PurchaseOrderSchema.safeParse(wrapper.data.purchaseOrder);
  if (!parsed.success) {
    throw new InvalidInboundPo(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  }
  const po = parsed.data;
  if (po.supplierDid !== ctx.myDid) throw new InvalidInboundPo(["PO is addressed to a different supplier"]);
  if (buyerDid === ctx.myDid) throw new InvalidInboundPo(["a Hub cannot send a PO to itself"]);

  return db.transaction((tx) => {
    const existing = tx.select().from(inboundPurchaseOrders)
      .where(and(eq(inboundPurchaseOrders.buyerDid, buyerDid), eq(inboundPurchaseOrders.poId, po.id))).get();

    if (existing) {
      const lines = tx.select().from(inboundPurchaseOrderLines)
        .where(and(eq(inboundPurchaseOrderLines.buyerDid, buyerDid), eq(inboundPurchaseOrderLines.poId, po.id))).all();
      const stored = JSON.stringify(
        lines.sort((a, b) => a.lineId.localeCompare(b.lineId))
          .map((l) => [l.lineId, l.sku, l.description, l.quantity, l.unitPriceMinor, l.lineTotalMinor])
      );
      if (existing.totalMinor !== po.totalMinor || existing.currency !== po.currency || stored !== canonicalLines(po)) {
        throw new ConflictingInboundPo(buyerDid, po.id);
      }
      return { po, duplicate: true };
    }

    tx.insert(inboundPurchaseOrders)
      .values({
        buyerDid, poId: po.id, supplierDid: ctx.myDid, currency: po.currency, totalMinor: po.totalMinor,
        issuedAt: po.createdAt, receivedAt: (ctx.now ?? new Date()).toISOString(),
      })
      .run();
    for (const l of po.lines) {
      tx.insert(inboundPurchaseOrderLines)
        .values({
          buyerDid, poId: po.id, lineId: l.id, sku: l.sku, description: l.description,
          quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, lineTotalMinor: l.lineTotalMinor,
        })
        .run();
    }
    return { po, duplicate: false };
  });
}

// ── Buyer side ───────────────────────────────────────────────────────────────

/**
 * Apply an acknowledgement from `senderDid`. Only the PO's supplier may
 * acknowledge it. pending -> acknowledged; a repeat is a no-op.
 */
export function applyPoAcknowledgement(
  db: ErpDb,
  senderDid: string,
  payload: unknown,
  now: Date = new Date()
): { status: string; changed: boolean } {
  const parsed = AckPayloadSchema.safeParse(payload);
  if (!parsed.success) throw new InvalidInboundPo(["payload is not a PurchaseOrderAck"]);
  const poId = parsed.data.poId;

  return db.transaction((tx) => {
    const po = tx.select().from(purchaseOrders).where(eq(purchaseOrders.id, poId)).get();
    if (!po) throw new PoNotFound(poId);
    if (po.supplierDid !== senderDid) throw new UnauthorizedAck(poId, senderDid);

    if (po.status === "pending") {
      tx.update(purchaseOrders)
        .set({ status: "acknowledged", updatedAt: now.toISOString() })
        .where(and(eq(purchaseOrders.id, poId), eq(purchaseOrders.status, "pending")))
        .run();
      return { status: "acknowledged", changed: true };
    }
    if (["acknowledged", "received", "invoiced", "paid"].includes(po.status)) {
      return { status: po.status, changed: false }; // already acknowledged or further along
    }
    throw new PoStatusConflict(poId, `is '${po.status}' and cannot be acknowledged`);
  });
}

// ── Router handler ───────────────────────────────────────────────────────────

export type P2PHandlerDeps = {
  /** This Hub. */
  myDid: string;
  vertical: B2BTransaction["vertical"];
  bus: B2BCommandBus;
  newId: () => string;
  now?: () => Date;
};

/**
 * The handler for module `P2P`, for startB2BRouter. Dispatches on `payload.kind`:
 * a PurchaseOrder is stored and acknowledged (an identical re-send is
 * acknowledged again, in case the first ack was lost); a PurchaseOrderAck updates
 * the buyer's PO. Unknown kinds throw, so the router reports them via onError.
 */
export function createP2PHandler(db: ErpDb, deps: P2PHandlerDeps): B2BModuleHandler {
  const now = deps.now ?? (() => new Date());
  return (message: InboundB2BMessage) => {
    const kind = (message.payload as { kind?: unknown } | null)?.kind;

    if (kind === "PurchaseOrder") {
      const { po } = receivePurchaseOrder(db, message.fromHub, message.payload, { myDid: deps.myDid, now: now() });
      const ack = buildPoAckMessage(po.id, {
        fromHubDid: deps.myDid, toHubDid: message.fromHub, vertical: deps.vertical,
        transactionId: deps.newId(), now: now(),
      });
      deps.bus.emit("B2BSendRequested", { toHubDID: message.fromHub, message: ack });
      return;
    }
    if (kind === "PurchaseOrderAck") {
      applyPoAcknowledgement(db, message.fromHub, message.payload, now());
      return;
    }
    if (kind === "InvoiceDispute") {
      receiveInvoiceDispute(db, message.fromHub, message.payload, { myDid: deps.myDid, now: now() });
      return;
    }
    throw new InvalidInboundPo([`unknown P2P message kind '${String(kind)}'`]);
  };
}
