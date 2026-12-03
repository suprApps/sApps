/**
 * Strips private fields from a tool result before it goes back to the agent (BYO-032).
 *
 * The same rule as the prompt context: no cost, margin, seat roster, billing, agent settings,
 * keys, secrets or contact details. Keys are compared after lower-casing and removing
 * non-letters, so "unit_cost", "unitCost" and "Unit-Cost" are all caught.
 *
 * It is a deny-list on purpose: a tool result has many shapes, and this is the last guard after
 * the domain API, which should already return only what the tool needs.
 *
 * The result is a fresh JSON-safe copy: functions, symbols and undefined are dropped, dates become
 * ISO strings, repeated or too-deep objects are dropped. The input is never changed.
 */

const normalise = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");

/** A key holding any of these is private. */
const PRIVATE_PARTS = ["cost", "margin", "secret", "password", "apikey", "keyref", "privatekey", "email", "phone", "token"];
/** A key equal to any of these is private. */
const PRIVATE_KEYS = new Set(
  ["cogs", "seatRoster", "billingHistory", "billingEvents", "agentConfig", "endpointUrl", "endpoint", "credentials", "supplierPrice"].map(normalise)
);

export function isPrivateKey(key: string): boolean {
  const k = normalise(key);
  return PRIVATE_KEYS.has(k) || PRIVATE_PARTS.some((p) => k.includes(p));
}

const MAX_DEPTH = 32;

export function stripPrivateFields(value: unknown): unknown {
  const onPath = new Set<object>();

  function walk(v: unknown, depth: number): unknown {
    if (v === null) return null;
    switch (typeof v) {
      case "string":
      case "boolean":
        return v;
      case "number":
        return Number.isFinite(v) ? v : null;
      case "bigint":
        return v.toString();
      case "object":
        break;
      default:
        return undefined; // function, symbol, undefined
    }
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
    if (depth >= MAX_DEPTH || onPath.has(v)) return undefined;
    onPath.add(v);
    try {
      if (Array.isArray(v)) return v.map((item) => walk(item, depth + 1) ?? null);
      const out: Record<string, unknown> = {};
      for (const [k, item] of Object.entries(v)) {
        if (isPrivateKey(k)) continue;
        const next = walk(item, depth + 1);
        // defineProperty, so a "__proto__" key stays a plain key and cannot change the prototype.
        if (next !== undefined) Object.defineProperty(out, k, { value: next, enumerable: true, writable: true, configurable: true });
      }
      return out;
    } finally {
      onPath.delete(v);
    }
  }

  return walk(value, 0) ?? null;
}
