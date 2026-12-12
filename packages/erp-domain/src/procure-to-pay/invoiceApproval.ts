/**
 * Purchase-to-invoice (P2I) evaluation: the one call a screen needs.
 *
 * Wraps the three-way match in rules.ts with zod-validated input and output, and
 * derives an approval status from the exceptions. Pure: no I/O, no clock, no random
 * source. It never throws for bad input; it returns `{ ok: false, errors }` instead.
 */

import { z } from "zod";
import {
  InvalidInvoice,
  InvalidPoStatus,
  invoicedByLine,
  NoGoodsReceipt,
  STRICT_TOLERANCE,
  matchInvoice,
} from "./rules.js";
import {
  GoodsReceiptNoteSchema,
  MatchExceptionSchema,
  PurchaseOrderSchema,
  SupplierInvoiceSchema,
  lineTotalMinor,
  type MatchException,
} from "./schemas.js";

/** awaiting_receipt: nothing received yet. exceptions_open: a person must act.
 *  disputed: the Hub keeps its own figures. approval_ready: matched or every exception resolved. */
export const INVOICE_APPROVAL_STATUSES = ["awaiting_receipt", "exceptions_open", "disputed", "approval_ready"] as const;
export type InvoiceApprovalStatus = (typeof INVOICE_APPROVAL_STATUSES)[number];

const pct = z.number().finite().min(0).max(1);

/** Allowed relative difference as a fraction (0.02 = 2%). Strict when omitted. */
export const MatchToleranceSchema = z.strictObject({ quantityPct: pct, pricePct: pct });

export const EvaluateInvoiceInputSchema = z.strictObject({
  po: PurchaseOrderSchema,
  grns: z.array(GoodsReceiptNoteSchema),
  invoice: SupplierInvoiceSchema,
  tolerance: MatchToleranceSchema.default(STRICT_TOLERANCE),
  /** Earlier invoices of the same PO (the evaluated invoice id is ignored). Omitted: none. */
  priorInvoices: z.array(SupplierInvoiceSchema).default([]),
});
export type EvaluateInvoiceInput = z.input<typeof EvaluateInvoiceInputSchema>;

export const LineMatchResultSchema = z.strictObject({
  poLineId: z.string().uuid(),
  orderedQty: z.number().finite(),
  receivedQty: z.number().finite(),
  invoicedQty: z.number().finite(),
  poUnitPriceMinor: z.number().int().nonnegative(),
  invoiceUnitPriceMinor: z.number().int().nonnegative(),
  /** invoice line total minus (invoiced quantity x PO price), minor units. Positive = overbilled. */
  priceVarianceMinor: z.number().int(),
  exceptionFields: z.array(z.enum(["quantity", "price"])),
});
export type LineMatchResult = z.infer<typeof LineMatchResultSchema>;

export const InvoiceEvaluationSchema = z.strictObject({
  invoiceId: z.string().uuid(),
  poId: z.string().uuid(),
  status: z.enum(INVOICE_APPROVAL_STATUSES),
  matched: z.boolean(),
  lines: z.array(LineMatchResultSchema),
  exceptions: z.array(MatchExceptionSchema),
});
export type InvoiceEvaluation = z.infer<typeof InvoiceEvaluationSchema>;

export type EvaluateInvoiceResult =
  | { ok: true; evaluation: InvoiceEvaluation }
  | { ok: false; code: "invalid_input" | "invalid_invoice" | "no_goods_receipt" | "invalid_po_status"; errors: string[] };

/** Approval status from the exceptions of one invoice. Open beats disputed beats resolved. */
export function approvalStatusFor(
  exceptions: readonly Pick<MatchException, "status">[],
  hasReceipt: boolean
): InvoiceApprovalStatus {
  if (!hasReceipt) return "awaiting_receipt";
  if (exceptions.some((e) => e.status === "open")) return "exceptions_open";
  if (exceptions.some((e) => e.status === "disputed")) return "disputed";
  return "approval_ready";
}

/** Validate the input, run the three-way match and return a screen-ready evaluation. */
export function evaluateInvoice(
  input: unknown,
  ctx: { newId: () => string; now: Date }
): EvaluateInvoiceResult {
  const parsed = EvaluateInvoiceInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, code: "invalid_input", errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
  }
  const { po, grns, invoice, tolerance, priorInvoices } = parsed.data;

  let exceptions: MatchException[];
  let matched: boolean;
  try {
    ({ matched, exceptions } = matchInvoice(po, grns, invoice, tolerance, ctx, invoicedByLine(po.id, priorInvoices, invoice.id)));
  } catch (e) {
    // matchInvoice only throws these for data problems; the tolerance was validated above.
    if (e instanceof InvalidPoStatus) return { ok: false, code: "invalid_po_status", errors: e.reasons };
    if (e instanceof NoGoodsReceipt) return { ok: false, code: "no_goods_receipt", errors: [e.message] };
    if (e instanceof InvalidInvoice) return { ok: false, code: "invalid_invoice", errors: e.reasons };
    throw e;
  }

  const received = new Map<string, number>();
  for (const g of grns) for (const l of g.lines) received.set(l.poLineId, (received.get(l.poLineId) ?? 0) + l.received);
  const poLines = new Map(po.lines.map((l) => [l.id, l]));

  const lines = invoice.lines.map((l) => {
    const poLine = poLines.get(l.poLineId)!; // matchInvoice rejected unknown lines
    return LineMatchResultSchema.parse({
      poLineId: l.poLineId,
      orderedQty: poLine.quantity,
      receivedQty: received.get(l.poLineId) ?? 0,
      invoicedQty: l.quantity,
      poUnitPriceMinor: poLine.unitPriceMinor,
      invoiceUnitPriceMinor: l.unitPriceMinor,
      priceVarianceMinor: lineTotalMinor(l.quantity, l.unitPriceMinor) - lineTotalMinor(l.quantity, poLine.unitPriceMinor),
      exceptionFields: exceptions.filter((x) => x.poLineId === l.poLineId).map((x) => x.field),
    });
  });

  return {
    ok: true,
    evaluation: InvoiceEvaluationSchema.parse({
      invoiceId: invoice.id,
      poId: po.id,
      status: approvalStatusFor(exceptions, true),
      matched,
      lines,
      exceptions,
    }),
  };
}
