/**
 * Order-to-cash orchestrator. Runs confirm, dispatch, invoice and payment reconciliation in
 * sequence by calling the existing service functions. It never throws on bad data: a failure is
 * returned with the step and an error code. Earlier steps stay as they are. Each step checks the
 * stored state first, so running it again resumes where it stopped and never repeats a step.
 * A failed step is stored as an exception state on the order (see exceptions.ts); a later run that
 * gets past that step resolves it.
 */

import { randomUUID } from "node:crypto";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { VerticalSchema } from "@sapps/shared-schemas";
import type { ErpDb } from "../db/client.js";
import { customerInvoices } from "../db/schema.js";
import { exceptionStateFor, recordOrderException, resolveOrderException, STEP_STATE } from "./exceptions.js";
import { PaymentSchema } from "./payments.js";
import { recordPayment } from "./paymentService.js";
import {
  confirmOrder, dispatchOrder, generateInvoice, loadSalesOrder,
  type OrderDispatchDeps,
} from "./service.js";

export const O2C_STEPS = ["confirm", "dispatch", "invoice", "payment"] as const;
export type O2cStep = (typeof O2C_STEPS)[number];

const text = z.string().min(1).max(200);

/** The facts that arrive from outside. The invoice id is not given: the run takes it from the invoice step. */
export const OrderToCashInputSchema = z.strictObject({
  orderId: text,
  vertical: VerticalSchema,
  dispatch: z.strictObject({
    dispatchedBy: text,
    lines: z.array(z.strictObject({
      orderLineId: text,
      quantity: z.number().positive(),
      lotId: text.optional(),
    })).min(1),
  }),
  invoice: z.strictObject({ invoiceNumber: text, dueAt: z.string().datetime().optional() }),
  payment: PaymentSchema.omit({ invoiceId: true }),
});
export type OrderToCashInput = z.infer<typeof OrderToCashInputSchema>;

const StepSchema = z.strictObject({ step: z.enum(O2C_STEPS), status: z.enum(["done", "skipped"]) });

const stateFields = {
  orderId: z.string(),
  steps: z.array(StepSchema),
  orderStatus: z.string().optional(),
  invoiceId: z.string().optional(),
  invoiceStatus: z.string().optional(),
};

export const OrderToCashResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true), ...stateFields,
    payment: z.strictObject({ outcome: z.string(), appliedMinor: z.number(), creditMinor: z.number() }).optional(),
  }),
  z.strictObject({
    ok: z.literal(false), ...stateFields,
    failedStep: z.enum([...O2C_STEPS, "input"]),
    code: z.string(),
    errors: z.array(z.string()),
  }),
]);
export type OrderToCashResult = z.infer<typeof OrderToCashResultSchema>;

export type OrderToCashDeps = {
  now?: Date;
  newId?: () => string;
  /** Passed to dispatchOrder (shipment tracking). */
  shipping?: OrderDispatchDeps["shipping"];
  /** Recorded as the resolver when a resumed run clears an exception. Default "system:o2c-orchestrator". */
  actor?: string;
};

/** Error class name -> stable code. Any other error becomes `<step>_failed`. */
const ERROR_CODES: Record<string, string> = {
  OrderNotFound: "order_not_found",
  OrderStateError: "order_state",
  InsufficientInventory: "stock_short",
  MissingInventoryItem: "missing_inventory_item",
  InvalidDispatch: "invalid_dispatch",
  ShipmentEventFailed: "shipment_failed",
  InvoiceAlreadyExists: "invoice_exists",
};

const POST_DISPATCH = new Set(["dispatched", "invoiced", "paid"]);

/**
 * Run (or resume) the whole order-to-cash chain for one order.
 * Order must be a draft to start; any later state skips the steps already done.
 * A failure is stored as an exception state on the order (one open per order and state). A step
 * that is done or skipped resolves its open exception, unless this run failed on it again.
 */
export function runOrderToCash(db: ErpDb, input: unknown, deps: OrderToCashDeps = {}): OrderToCashResult {
  const result = runSteps(db, input, deps);
  const failedState = result.ok ? undefined : exceptionStateFor(result.failedStep, result.code);
  for (const { step } of result.steps) {
    if (STEP_STATE[step] === failedState) continue;
    resolveOrderException(
      db, { orderId: result.orderId, state: STEP_STATE[step], resolvedBy: deps.actor ?? "system:o2c-orchestrator" },
      deps.now ? { now: deps.now } : {},
    );
  }
  if (!result.ok && failedState && result.failedStep !== "input") {
    recordOrderException(
      db, { orderId: result.orderId, state: failedState, step: result.failedStep, code: result.code, message: result.errors.join("; ").slice(0, 2000) },
      { ...(deps.now ? { now: deps.now } : {}), ...(deps.newId ? { newId: deps.newId } : {}) },
    );
  }
  return result;
}

function runSteps(db: ErpDb, input: unknown, deps: OrderToCashDeps): OrderToCashResult {
  const parsed = OrderToCashInputSchema.safeParse(input);
  if (!parsed.success) {
    const orderId = typeof (input as { orderId?: unknown } | null)?.orderId === "string" ? (input as { orderId: string }).orderId : "";
    return {
      ok: false, orderId, steps: [], failedStep: "input", code: "invalid_input",
      errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    };
  }
  const { orderId, vertical, dispatch, invoice, payment } = parsed.data;
  const newId = deps.newId ?? randomUUID;
  const now = deps.now;
  const steps: Array<{ step: O2cStep; status: "done" | "skipped" }> = [];
  let invoiceId: string | undefined;

  const snapshot = () => {
    let orderStatus: string | undefined;
    try { orderStatus = loadSalesOrder(db, orderId).status; } catch { /* order missing */ }
    const inv = invoiceId
      ? db.select({ status: customerInvoices.status }).from(customerInvoices).where(eq(customerInvoices.id, invoiceId)).get()
      : undefined;
    return {
      orderId, steps: [...steps],
      ...(orderStatus ? { orderStatus } : {}),
      ...(invoiceId ? { invoiceId } : {}),
      ...(inv ? { invoiceStatus: inv.status } : {}),
    };
  };
  const fail = (step: O2cStep, code: string, errors: string[]): OrderToCashResult =>
    ({ ok: false, ...snapshot(), failedStep: step, code, errors });
  const failWith = (step: O2cStep, err: unknown): OrderToCashResult => {
    const name = err instanceof Error ? err.name : "";
    return fail(step, ERROR_CODES[name] ?? `${step}_failed`, [err instanceof Error ? err.message : String(err)]);
  };

  let order;
  try { order = loadSalesOrder(db, orderId); } catch (err) { return failWith("confirm", err); }
  let status: string = order.status;

  // confirm
  if (status === "draft") {
    try { confirmOrder(db, orderId, { vertical, ...(now ? { now } : {}), newId }); } catch (err) { return failWith("confirm", err); }
    steps.push({ step: "confirm", status: "done" });
    status = "confirmed";
  } else if (status === "cancelled") {
    return fail("confirm", "order_state", [`order ${orderId} is cancelled`]);
  } else steps.push({ step: "confirm", status: "skipped" });

  // dispatch
  if (POST_DISPATCH.has(status)) steps.push({ step: "dispatch", status: "skipped" });
  else {
    try {
      const r = dispatchOrder(db, orderId, dispatch, { newId, ...(now ? { now } : {}), ...(deps.shipping ? { shipping: deps.shipping } : {}) });
      steps.push({ step: "dispatch", status: "done" });
      if (r.orderStatus !== "dispatched") {
        return fail("dispatch", "dispatch_incomplete", ["some lines are still undispatched; run again with the remaining lines"]);
      }
    } catch (err) { return failWith("dispatch", err); }
  }

  // invoice
  const live = db.select({ id: customerInvoices.id }).from(customerInvoices)
    .where(and(eq(customerInvoices.orderId, orderId), ne(customerInvoices.status, "void"))).get();
  if (live) {
    invoiceId = live.id;
    steps.push({ step: "invoice", status: "skipped" });
  } else {
    try {
      invoiceId = generateInvoice(db, orderId, { newId, invoiceNumber: invoice.invoiceNumber, ...(now ? { now } : {}), ...(invoice.dueAt ? { dueAt: invoice.dueAt } : {}) }).id;
    } catch (err) { return failWith("invoice", err); }
    steps.push({ step: "invoice", status: "done" });
  }

  // payment
  const stored = db.select({ status: customerInvoices.status }).from(customerInvoices).where(eq(customerInvoices.id, invoiceId)).get()!;
  if (stored.status === "paid") {
    steps.push({ step: "payment", status: "skipped" });
    return { ok: true, ...snapshot() };
  }
  let paid;
  try { paid = recordPayment(db, { ...payment, invoiceId }, now ? { now } : {}); } catch (err) { return failWith("payment", err); }
  if (!paid.ok) return fail("payment", paid.code, paid.errors);
  const r = paid.result;
  if (r.outcome === "short") {
    return fail("payment", "payment_short", [`paid ${r.appliedMinor}, balance ${r.balanceMinor} still open`]);
  }
  if (r.outcome === "duplicate") return fail("payment", "payment_duplicate", [`payment ${r.paymentId} was already received`]);
  steps.push({ step: "payment", status: "done" });
  return { ok: true, ...snapshot(), payment: { outcome: r.outcome, appliedMinor: r.appliedMinor, creditMinor: r.creditMinor } };
}

