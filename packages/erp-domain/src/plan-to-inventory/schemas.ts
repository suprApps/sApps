/**
 * Plan-to-Inventory zod schemas — TASK-ERP-010.
 * Single source of truth for P2I domain objects. The drizzle tables in
 * src/db/schema.ts store the same fields.
 *
 * Quantities are finite JS numbers (SQLite REAL). Timestamps are ISO-8601.
 */

import { z } from "zod";

const finite = z.number().finite();
const positive = finite.positive();
const iso = z.string().datetime();
const id = z.string().min(1);

// ── Lot ───────────────────────────────────────────────────────────────────────

export const LotSchema = z
  .object({
    lotId: z.string().uuid(),
    hubId: id,
    inventoryId: id, // inventory item (product) this lot belongs to
    quantity: positive,
    unit: id,
    producedAt: iso,
    expiresAt: iso.optional(),
    metadata: z.record(z.string(), z.string()).optional(),
  })
  .refine((l) => !l.expiresAt || Date.parse(l.expiresAt) > Date.parse(l.producedAt), {
    message: "expiresAt must be after producedAt",
    path: ["expiresAt"],
  });
export type Lot = z.infer<typeof LotSchema>;

// ── Inventory transaction (append-only) ──────────────────────────────────────

export const INVENTORY_TX_KINDS = ["receipt", "issue", "adjustment", "transfer"] as const;
export const INVENTORY_TX_REASONS = ["production", "purchase", "sale", "adjustment", "wastage"] as const;

export const InventoryTransactionSchema = z
  .object({
    id: z.string().uuid(),
    inventoryId: id,
    kind: z.enum(INVENTORY_TX_KINDS),
    reason: z.enum(INVENTORY_TX_REASONS),
    qty: finite, // positive = in, negative = out
    lotId: z.string().uuid().optional(),
    sourceRef: z.string().min(1).optional(), // poId, orderId, planId
    actorDid: z.string().startsWith("did:"),
    createdAt: iso,
  })
  .superRefine((t, ctx) => {
    if (t.qty === 0) {
      ctx.addIssue({ code: "custom", path: ["qty"], message: "qty must not be zero" });
    }
    if (t.kind === "receipt" && t.qty < 0) {
      ctx.addIssue({ code: "custom", path: ["qty"], message: "receipt qty must be positive" });
    }
    if (t.kind === "issue" && t.qty > 0) {
      ctx.addIssue({ code: "custom", path: ["qty"], message: "issue qty must be negative" });
    }
  });
export type InventoryTransaction = z.infer<typeof InventoryTransactionSchema>;

// ── Production plan ──────────────────────────────────────────────────────────

export const PRODUCTION_PLAN_STATUSES = ["draft", "active", "completed", "cancelled"] as const;

export const ProductionPlanSchema = z.object({
  planId: z.string().uuid(),
  hubId: id,
  bomId: z.string().uuid(),
  targetQty: positive,
  unit: id,
  scheduledAt: iso,
  status: z.enum(PRODUCTION_PLAN_STATUSES),
});
export type ProductionPlan = z.infer<typeof ProductionPlanSchema>;
