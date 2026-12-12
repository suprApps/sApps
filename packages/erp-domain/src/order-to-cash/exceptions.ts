/**
 * Order-to-cash exception states. A failed stage is stored on the order so work can run from a
 * queue. One open exception per order and state: a repeated failure updates the open row, it
 * never adds a second. A later success resolves it and keeps the row, with who and when.
 * Nothing here throws on bad data: a bad input or an unknown order returns `{ ok: false }`.
 */

import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ErpDb } from "../db/client.js";
import { orderExceptions, salesOrders } from "../db/schema.js";

export const ORDER_EXCEPTION_STATES = ["stock_short", "shipment_failed", "invoice_mismatch", "payment_unmatched"] as const;
export const OrderExceptionStateSchema = z.enum(ORDER_EXCEPTION_STATES);
export type OrderExceptionState = z.infer<typeof OrderExceptionStateSchema>;

const text = z.string().min(1).max(500);
const stamp = z.string().datetime();

/** The facts that open (or refresh) an exception. */
export const RecordOrderExceptionInputSchema = z.strictObject({
  orderId: text,
  state: OrderExceptionStateSchema,
  step: z.enum(["confirm", "dispatch", "invoice", "payment"]),
  code: text,
  message: z.string().max(2000),
});
export type RecordOrderExceptionInput = z.infer<typeof RecordOrderExceptionInputSchema>;

/** A stored exception. */
export const OrderExceptionSchema = z.strictObject({
  id: z.string().min(1),
  orderId: z.string().min(1),
  state: OrderExceptionStateSchema,
  step: z.enum(["confirm", "dispatch", "invoice", "payment"]),
  code: z.string().min(1),
  message: z.string(),
  status: z.enum(["open", "resolved"]),
  occurrences: z.number().int().min(1),
  openedAt: stamp,
  lastSeenAt: stamp,
  resolvedAt: stamp.nullable(),
  resolvedBy: z.string().min(1).nullable(),
}).refine((e) => (e.status === "resolved" ? e.resolvedAt !== null && e.resolvedBy !== null : e.resolvedAt === null && e.resolvedBy === null), {
  message: "a resolved exception needs resolvedAt and resolvedBy; an open one has neither",
});
export type OrderException = z.infer<typeof OrderExceptionSchema>;

export const ResolveOrderExceptionInputSchema = z.strictObject({
  orderId: text,
  state: OrderExceptionStateSchema,
  resolvedBy: text,
});

export type RecordOrderExceptionResult =
  | { ok: true; created: boolean; exception: OrderException }
  | { ok: false; code: "invalid_input" | "order_not_found"; errors: string[] };

export type ResolveOrderExceptionResult =
  | { ok: true; exception: OrderException }
  | { ok: false; code: "invalid_input" | "not_open"; errors: string[] };

const issues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);

/** Orchestrator failure code -> exception state. Codes not listed fall back to the failed step. */
export const FAILURE_CODE_STATE: Readonly<Record<string, OrderExceptionState>> = {
  stock_short: "stock_short",
  missing_inventory_item: "stock_short",
  shipment_failed: "shipment_failed",
  invalid_dispatch: "shipment_failed",
  dispatch_incomplete: "shipment_failed",
  invoice_failed: "invoice_mismatch",
  invoice_exists: "invoice_mismatch",
  invoice_void: "invoice_mismatch",
  invoice_not_found: "invoice_mismatch",
  payment_short: "payment_unmatched",
  payment_duplicate: "payment_unmatched",
  payment_failed: "payment_unmatched",
  currency_mismatch: "payment_unmatched",
};

/** The step whose success clears each state. */
export const STEP_STATE: Readonly<Record<"confirm" | "dispatch" | "invoice" | "payment", OrderExceptionState>> = {
  confirm: "stock_short",
  dispatch: "shipment_failed",
  invoice: "invoice_mismatch",
  payment: "payment_unmatched",
};

/**
 * The state for a failed step and code, or undefined when none applies (bad input, unknown order,
 * a cancelled or wrong-state order, a confirm failure that is not about stock).
 */
export function exceptionStateFor(step: string, code: string): OrderExceptionState | undefined {
  if (step === "input" || code === "order_not_found") return undefined;
  const byCode = FAILURE_CODE_STATE[code];
  if (byCode) return byCode;
  return step === "confirm" || !(step in STEP_STATE) ? undefined : STEP_STATE[step as keyof typeof STEP_STATE];
}

const toException = (row: typeof orderExceptions.$inferSelect): OrderException => OrderExceptionSchema.parse(row);

/** Open an exception for the order and state, or refresh the open one (code, message, count). */
export function recordOrderException(
  db: ErpDb, input: unknown, deps: { now?: Date; newId?: () => string } = {},
): RecordOrderExceptionResult {
  const parsed = RecordOrderExceptionInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_input", errors: issues(parsed.error) };
  const d = parsed.data;
  return db.transaction((tx) => {
    if (!tx.select({ id: salesOrders.id }).from(salesOrders).where(eq(salesOrders.id, d.orderId)).get()) {
      return { ok: false, code: "order_not_found", errors: [`order ${d.orderId} not found`] } as const;
    }
    const at = (deps.now ?? new Date()).toISOString();
    const open = and(eq(orderExceptions.orderId, d.orderId), eq(orderExceptions.state, d.state), eq(orderExceptions.status, "open"));
    const existing = tx.select().from(orderExceptions).where(open).get();
    if (existing) {
      const row = tx.update(orderExceptions)
        .set({ step: d.step, code: d.code, message: d.message, occurrences: existing.occurrences + 1, lastSeenAt: at })
        .where(eq(orderExceptions.id, existing.id)).returning().get();
      return { ok: true, created: false, exception: toException(row) } as const;
    }
    const row = tx.insert(orderExceptions).values({
      id: (deps.newId ?? randomUUID)(), orderId: d.orderId, state: d.state, step: d.step, code: d.code,
      message: d.message, status: "open", occurrences: 1, openedAt: at, lastSeenAt: at,
    }).returning().get();
    return { ok: true, created: true, exception: toException(row) } as const;
  });
}

/** The queue: open exceptions, oldest first. Optionally one state or one order. */
export function listOpenExceptions(db: ErpDb, filter: { state?: OrderExceptionState; orderId?: string } = {}): OrderException[] {
  const rows = db.select().from(orderExceptions)
    .where(and(
      eq(orderExceptions.status, "open"),
      filter.state ? eq(orderExceptions.state, filter.state) : undefined,
      filter.orderId ? eq(orderExceptions.orderId, filter.orderId) : undefined,
    ))
    .orderBy(asc(orderExceptions.openedAt), asc(orderExceptions.id)).all();
  return rows.map(toException);
}

/** Clear the open exception for the order and state, recording who and when. */
export function resolveOrderException(db: ErpDb, input: unknown, deps: { now?: Date } = {}): ResolveOrderExceptionResult {
  const parsed = ResolveOrderExceptionInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_input", errors: issues(parsed.error) };
  const { orderId, state, resolvedBy } = parsed.data;
  const row = db.update(orderExceptions)
    .set({ status: "resolved", resolvedAt: (deps.now ?? new Date()).toISOString(), resolvedBy })
    .where(and(eq(orderExceptions.orderId, orderId), eq(orderExceptions.state, state), eq(orderExceptions.status, "open")))
    .returning().get();
  if (!row) return { ok: false, code: "not_open", errors: [`no open ${state} exception for order ${orderId}`] };
  return { ok: true, exception: toException(row) };
}
