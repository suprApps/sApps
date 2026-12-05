// Inventory log filters from the page URL. Only well-formed values are kept; dates are whole UTC days.
import { INVENTORY_REASONS, type InventoryQuery } from "./services/domainApi.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function inventoryFilterFrom(url: URL): { form: Record<"sku" | "lot" | "reason" | "from" | "to", string>; query: InventoryQuery } {
  const p = (k: string) => (url.searchParams.get(k) ?? "").trim();
  const sku = p("sku").slice(0, 100);
  const lotId = UUID.test(p("lot")) ? p("lot") : "";
  const reason = (INVENTORY_REASONS as readonly string[]).includes(p("reason")) ? (p("reason") as NonNullable<InventoryQuery["reason"]>) : undefined;
  const from = DAY.test(p("from")) ? p("from") : "";
  const to = DAY.test(p("to")) ? p("to") : "";
  return {
    form: { sku, lot: lotId, reason: reason ?? "", from, to },
    query: {
      ...(sku ? { sku } : {}),
      ...(lotId ? { lotId } : {}),
      ...(reason ? { reason } : {}),
      ...(from ? { from: `${from}T00:00:00.000Z` } : {}),
      ...(to ? { to: `${to}T23:59:59.999Z` } : {}),
    },
  };
}
