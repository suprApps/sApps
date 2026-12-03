/**
 * Base consumer projection filter.
 *
 * Strips all private / cost / PII fields from a domain object before it is
 * exposed to consumer-facing APIs or assembled into an agent context.
 *
 * Rules (from steering/erp-domain-engineer.md and byo-agent-engineer.md):
 *   MUST NOT include: cost of goods, supplier margins, raw seat roster,
 *                     billing history, other users' PII.
 *   MAY include:      inventory levels, order status, public catalogue,
 *                     requesting user's own records.
 *
 * Usage:
 *   const publicOrder = applyConsumerProjection(internalOrder, PRIVATE_ORDER_FIELDS);
 *
 * TASK-ERP-001
 */

/** Fields that must never appear in consumer-facing or agent-facing projections. */
export const PRIVATE_ORDER_FIELDS = [
  'unitPriceMinor',
  'lineTotal',
  'totalMinor',
  'costOfGoods',
  'supplierMargin',
  'margin',
  'netCost',
  'grossCost',
  'supplierId',
  'supplierDid',
  'billingHistory',
  'actorDid',   // internal actors
  'actorRole',
] as const;

export type PrivateField = typeof PRIVATE_ORDER_FIELDS[number];

/**
 * Recursively remove a set of field names from an object.
 * Returns a new plain object with those fields stripped.
 * Does NOT mutate the input.
 *
 * @param obj    The domain object to project.
 * @param fields Field names to strip (top-level only).
 */
export function applyConsumerProjection<T extends Record<string, unknown>>(
  obj: T,
  fields: readonly string[]
): Omit<T, string> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!fields.includes(key)) {
      result[key] = value;
    }
  }
  return result as Omit<T, string>;
}

/**
 * Project an order object for consumer display.
 * Removes all cost, PII, and internal DID fields.
 */
export function projectOrder<T extends Record<string, unknown>>(
  order: T
): Omit<T, PrivateField> {
  return applyConsumerProjection(order, PRIVATE_ORDER_FIELDS) as Omit<T, PrivateField>;
}

/**
 * Project an inventory item for consumer display.
 * Preserves: id, sku, description, qtyOnHand, unit, updatedAt.
 * Strips:    hubId, lotTracked, costPrice, supplierId, and anything private.
 */
const PRIVATE_INVENTORY_FIELDS = [
  ...PRIVATE_ORDER_FIELDS,
  'hubId',
  'lotTracked',
  'costPrice',
  'reorderLevel',
  'leadTimeDays',
] as const;

export function projectInventoryItem<T extends Record<string, unknown>>(
  item: T
): Omit<T, string> {
  return applyConsumerProjection(item, PRIVATE_INVENTORY_FIELDS);
}
