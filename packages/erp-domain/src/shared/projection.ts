/**
 * Consumer projection: the one gate between private Hub state and anything shown to a
 * consumer, a peer, or an agent prompt.
 *
 * Rules (steering/erp-domain-engineer.md, byo-agent-engineer.md):
 *   MUST NOT include: cost of goods, supplier margins, raw seat roster,
 *                     billing history, other users' PII, agent keys.
 *   MAY include:      inventory levels, order status, public catalogue,
 *                     the requesting user's own records.
 *
 * Two layers, because each covers the other's weak point:
 *   1. An ALLOWLIST where the public shape is known (`projectInventoryItem`): a field added
 *      to the table later is hidden until someone decides to expose it.
 *   2. A DENYLIST applied to everything, at every depth and in any spelling (`cost_of_goods`,
 *      `CostOfGoods` and `costOfGoods` are the same name). It catches what the allowlist is
 *      not asked about, such as the lines inside an order.
 *
 * The output is always a fresh plain-data copy: no prototypes, methods, cycles or typed arrays.
 *
 * TASK-ERP-001 (first version), TASK-ERP-060 (audit fixes: depth, spelling, allowlist, hostile input)
 */

/** Names that must never appear in a consumer-facing or agent-facing projection. */
export const PRIVATE_ORDER_FIELDS = [
  'unitPriceMinor',
  'lineTotal',
  'totalMinor',
  'costOfGoods',
  'supplierMargin',
  'margin',
  'netCost',
  'grossCost',
  'unitCost',
  'totalCost',
  'costPrice',
  'supplierId',
  'supplierDid',
  'billingHistory',
  'seatRoster',
  'agentConfig',
  'keyRef',
  'actorDid',   // internal actors
  'actorRole',
] as const;

export type PrivateField = typeof PRIVATE_ORDER_FIELDS[number];

/** Deepest nesting a projection will read. Deeper input is refused, not truncated. */
export const MAX_PROJECTION_DEPTH = 64;

/** "costOfGoods", "cost_of_goods", "Cost-Of-Goods" and "COSTOFGOODS" all become "costofgoods". */
const normalise = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

const OMIT = Symbol('omit');

function strip(value: unknown, blocked: ReadonlySet<string>, depth: number, ancestors: Set<object>): unknown {
  if (value === null || value === undefined) return value;
  switch (typeof value) {
    case 'string': case 'number': case 'boolean': case 'bigint':
      return value;
    case 'function': case 'symbol':
      return OMIT;
  }

  const obj = value as object;
  if (obj instanceof Date) return new Date(obj.getTime());
  // Binary data, maps and sets are not consumer data. Drop them rather than guess.
  if (ArrayBuffer.isView(obj) || obj instanceof ArrayBuffer || obj instanceof Map || obj instanceof Set) return OMIT;
  if (ancestors.has(obj)) return OMIT; // a cycle: leave it out
  if (depth >= MAX_PROJECTION_DEPTH) throw new RangeError(`projection input is nested deeper than ${MAX_PROJECTION_DEPTH} levels`);

  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      return obj.map((item) => strip(item, blocked, depth + 1, ancestors)).filter((item) => item !== OMIT);
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(obj)) {
      if (key === '__proto__') continue; // from parsed JSON; never copy it
      if (blocked.has(normalise(key))) continue;
      const clean = strip(item, blocked, depth + 1, ancestors);
      if (clean !== OMIT) out[key] = clean;
    }
    return out;
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * Copy `obj` without any field named in `fields`, at every depth and in any spelling.
 * Does not change the input. Throws RangeError for input nested deeper than
 * MAX_PROJECTION_DEPTH, and TypeError if `obj` is not an object.
 */
export function applyConsumerProjection(
  obj: Record<string, unknown>,
  fields: readonly string[]
): Record<string, unknown> {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new TypeError('applyConsumerProjection expects an object');
  }
  return strip(obj, new Set(fields.map(normalise)), 0, new Set()) as Record<string, unknown>;
}

/**
 * Project an order object for consumer display.
 * Removes all cost, PII, and internal DID fields, including inside its lines.
 */
export function projectOrder<T extends Record<string, unknown>>(order: T): Omit<T, PrivateField> {
  return applyConsumerProjection(order, PRIVATE_ORDER_FIELDS) as Omit<T, PrivateField>;
}

/** The only inventory fields a consumer is shown. Anything else is hidden until added here. */
export const PUBLIC_INVENTORY_FIELDS = ['id', 'sku', 'description', 'qtyOnHand', 'unit', 'updatedAt'] as const;

/**
 * Project an inventory item for consumer display: an allowlist of PUBLIC_INVENTORY_FIELDS,
 * then the private-name filter over what remains.
 */
export function projectInventoryItem(item: Record<string, unknown>): Record<string, unknown> {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    throw new TypeError('projectInventoryItem expects an object');
  }
  const picked: Record<string, unknown> = {};
  for (const field of PUBLIC_INVENTORY_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(item, field)) picked[field] = item[field];
  }
  return applyConsumerProjection(picked, PRIVATE_ORDER_FIELDS);
}
