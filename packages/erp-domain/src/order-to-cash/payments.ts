/**
 * Order-to-cash payment reconciliation: match one customer payment to a customer invoice.
 *
 * Pure: no I/O, no clock, no random source. It never throws for bad data; it returns
 * `{ ok: false, code, errors }` instead. Money is integer minor units.
 */

import { z } from "zod";
import { INVOICE_STATUSES } from "./schemas.js";

const text = z.string().min(1).max(200);
const minor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const currency = z.string().regex(/^[A-Z]{3}$/);

export const PAYMENT_OUTCOMES = ["exact", "short", "over", "duplicate"] as const;
export type PaymentOutcome = (typeof PAYMENT_OUTCOMES)[number];

/**
 * Allowed gap, in minor units, between a payment and the open balance for it still to count as `exact`.
 * Per currency. A currency not listed uses DEFAULT_PAYMENT_TOLERANCE_MINOR (0: the amount must match to the cent).
 */
export const PAYMENT_TOLERANCE_MINOR: Readonly<Record<string, number>> = { ZAR: 0, USD: 0, EUR: 0 };
export const DEFAULT_PAYMENT_TOLERANCE_MINOR = 0;

export function paymentToleranceMinor(currencyCode: string): number {
  return PAYMENT_TOLERANCE_MINOR[currencyCode] ?? DEFAULT_PAYMENT_TOLERANCE_MINOR;
}

/** A payment received against a customer invoice. `id` is the payer or gateway's own payment id. */
export const PaymentSchema = z.strictObject({
  id: text,
  invoiceId: z.string().uuid(),
  reference: text,
  currency,
  amountMinor: minor.positive(),
  receivedAt: z.string().datetime(),
});
export type Payment = z.infer<typeof PaymentSchema>;

export const ReconciliationResultSchema = z.strictObject({
  paymentId: text,
  invoiceId: z.string().uuid(),
  reference: text,
  outcome: z.enum(PAYMENT_OUTCOMES),
  currency,
  receivedAt: z.string().datetime(),
  invoiceTotalMinor: minor,
  /** The part of this payment that reduced the invoice balance. */
  appliedMinor: minor,
  /** Over-payment kept as credit for the customer. */
  creditMinor: minor,
  /** What is still owed on the invoice after this payment. */
  balanceMinor: minor,
  /** `paid` when nothing more is owed, otherwise the invoice stays `issued` (open). */
  invoiceStatus: z.enum(INVOICE_STATUSES),
});
export type ReconciliationResult = z.infer<typeof ReconciliationResultSchema>;

/** The facts about the invoice the rule needs. */
export const ReconcileInvoiceSchema = z.strictObject({
  id: z.string().uuid(),
  currency,
  status: z.enum(INVOICE_STATUSES),
  totalMinor: minor,
});

export const ReconcileInputSchema = z.strictObject({
  payment: PaymentSchema,
  invoice: ReconcileInvoiceSchema,
  /** Payments already accepted on this invoice (never duplicates). */
  priorPayments: z.array(PaymentSchema.extend({ appliedMinor: minor })).default([]),
  toleranceMinor: minor.optional(),
});
export type ReconcileInput = z.input<typeof ReconcileInputSchema>;

export type ReconcileResult =
  | { ok: true; result: ReconciliationResult }
  | { ok: false; code: "invalid_input" | "currency_mismatch" | "invoice_void"; errors: string[] };

/**
 * Decide what a payment means for an invoice.
 * - duplicate: same payment id, or same reference and amount, already accepted. Nothing applied, no credit.
 * - exact: amount equals the open balance, within the tolerance. The invoice becomes paid.
 * - short: amount is below the balance. The invoice stays issued with the rest as balance.
 * - over: amount is above the balance. The invoice becomes paid; the excess is credit.
 * A payment on an already paid invoice is all credit.
 */
export function reconcilePayment(input: unknown): ReconcileResult {
  const parsed = ReconcileInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, code: "invalid_input", errors: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  }
  const { payment, invoice, priorPayments } = parsed.data;
  if (payment.invoiceId !== invoice.id) {
    return { ok: false, code: "invalid_input", errors: ["payment.invoiceId: does not match the invoice"] };
  }
  if (invoice.status === "void") return { ok: false, code: "invoice_void", errors: [`invoice ${invoice.id} is void`] };
  if (payment.currency !== invoice.currency) {
    return { ok: false, code: "currency_mismatch", errors: [`payment is ${payment.currency}; invoice is ${invoice.currency}`] };
  }

  const paidBefore = priorPayments.reduce((s, p) => s + p.appliedMinor, 0);
  const balanceBefore = Math.max(invoice.totalMinor - paidBefore, 0);
  const base = {
    paymentId: payment.id, invoiceId: invoice.id, reference: payment.reference, currency: payment.currency,
    receivedAt: payment.receivedAt, invoiceTotalMinor: invoice.totalMinor,
  };

  const isDuplicate = priorPayments.some((p) => p.id === payment.id || (p.reference === payment.reference && p.amountMinor === payment.amountMinor));
  if (isDuplicate) {
    return done({ ...base, outcome: "duplicate", appliedMinor: 0, creditMinor: 0, balanceMinor: balanceBefore, invoiceStatus: invoice.status });
  }

  const tolerance = parsed.data.toleranceMinor ?? paymentToleranceMinor(payment.currency);
  const gap = balanceBefore - payment.amountMinor; // > 0: still owed. < 0: too much.
  if (balanceBefore > 0 && Math.abs(gap) <= tolerance) {
    return done({ ...base, outcome: "exact", appliedMinor: balanceBefore, creditMinor: 0, balanceMinor: 0, invoiceStatus: "paid" });
  }
  if (gap > 0) {
    return done({ ...base, outcome: "short", appliedMinor: payment.amountMinor, creditMinor: 0, balanceMinor: gap, invoiceStatus: "issued" });
  }
  return done({
    ...base, outcome: "over", appliedMinor: balanceBefore, creditMinor: payment.amountMinor - balanceBefore,
    balanceMinor: 0, invoiceStatus: "paid",
  });
}

function done(result: ReconciliationResult): ReconcileResult {
  return { ok: true, result: ReconciliationResultSchema.parse(result) };
}
