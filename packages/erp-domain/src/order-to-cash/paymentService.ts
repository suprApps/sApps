/**
 * Order-to-cash payment service. Persistence around the pure rule in payments.ts.
 * One payment is stored, the invoice and the order are updated, all in one transaction.
 */

import { and, eq } from "drizzle-orm";
import type { ErpDb } from "../db/client.js";
import { customerInvoices, customerPayments, salesOrders } from "../db/schema.js";
import { PaymentSchema, reconcilePayment, type ReconcileResult } from "./payments.js";

export type RecordPaymentResult =
  | ReconcileResult
  | { ok: false; code: "invoice_not_found"; errors: string[] };

/**
 * Reconcile a payment against its invoice and store the outcome.
 * - exact / short / over: the payment row is stored. A full match (exact or over) sets the invoice
 *   issued -> paid, and the order dispatched or invoiced -> paid. A short payment changes no status.
 * - duplicate: nothing is stored or changed.
 * Bad input, an unknown or void invoice, or a currency mismatch returns `{ ok: false }` and writes nothing.
 */
export function recordPayment(db: ErpDb, input: unknown, deps: { now?: Date } = {}): RecordPaymentResult {
  const payment = PaymentSchema.safeParse(input);
  if (!payment.success) return reconcilePayment({ payment: input, invoice: undefined });

  return db.transaction((tx) => {
    const inv = tx.select().from(customerInvoices).where(eq(customerInvoices.id, payment.data.invoiceId)).get();
    if (!inv) return { ok: false, code: "invoice_not_found", errors: [`invoice ${payment.data.invoiceId} not found`] } as const;

    const prior = tx.select().from(customerPayments).where(eq(customerPayments.invoiceId, inv.id)).all();
    const outcome = reconcilePayment({
      payment: payment.data,
      invoice: { id: inv.id, currency: inv.currency, status: inv.status, totalMinor: inv.totalMinor },
      priorPayments: prior.map(({ id, invoiceId, reference, currency, amountMinor, receivedAt, appliedMinor }) => ({ id, invoiceId, reference, currency, amountMinor, receivedAt, appliedMinor })),
    });
    if (!outcome.ok || outcome.result.outcome === "duplicate") return outcome;

    const r = outcome.result;
    const stamp = (deps.now ?? new Date()).toISOString();
    tx.insert(customerPayments).values({
      id: r.paymentId, invoiceId: r.invoiceId, reference: r.reference, currency: r.currency, amountMinor: payment.data.amountMinor,
      appliedMinor: r.appliedMinor, creditMinor: r.creditMinor, outcome: r.outcome, receivedAt: r.receivedAt,
    }).run();

    if (r.invoiceStatus === "paid" && inv.status === "issued") {
      tx.update(customerInvoices).set({ status: "paid" }).where(and(eq(customerInvoices.id, inv.id), eq(customerInvoices.status, "issued"))).run();
      // Only an order the goods have left, or one already marked invoiced, is settled by payment.
      for (const from of ["invoiced", "dispatched"]) {
        tx.update(salesOrders).set({ status: "paid", updatedAt: stamp })
          .where(and(eq(salesOrders.id, inv.orderId), eq(salesOrders.status, from))).run();
      }
    }
    return outcome;
  });
}
