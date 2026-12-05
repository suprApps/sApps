// Procure-to-Pay view helpers (TASK-UI-022): sorting, labels, money and the plain-words exception diff.
// Pure functions, unit-tested; the pages only render what these return.
import { PO_STATUSES, type MatchExceptionView, type PoLine, type PoSummary } from "./services/domainApi.js";
import { rand } from "./bomLabels.js";

export const SORT_KEYS = ["age", "status", "supplier", "value"] as const;
export type SortKey = (typeof SORT_KEYS)[number];
export type SortDir = "asc" | "desc";
export type PoSort = { key: SortKey; dir: SortDir };

export const SORT_LABEL: Record<SortKey, string> = { age: "Age", status: "Status", supplier: "Supplier", value: "Value" };

/** Sort from the URL (?sort=&dir=). Default "age asc": the youngest (newest) PO first. */
export function sortFrom(params: URLSearchParams): PoSort {
  const raw = params.get("sort") ?? "";
  const key = (SORT_KEYS as readonly string[]).includes(raw) ? (raw as SortKey) : "age";
  return { key, dir: params.get("dir") === "desc" ? "desc" : "asc" };
}

/** Whole days between `createdAt` and `now` (never negative). */
export function ageDays(createdAt: string, now: number): number {
  const t = Date.parse(createdAt);
  return Number.isNaN(t) ? 0 : Math.max(0, Math.floor((now - t) / 86_400_000));
}

/** A stable sort: ties keep the Hub's order (newest first). Age asc = youngest first. */
export function sortPurchaseOrders(list: readonly PoSummary[], sort: PoSort): PoSummary[] {
  const rank = (s: PoSummary["status"]) => PO_STATUSES.indexOf(s);
  const cmp: Record<SortKey, (a: PoSummary, b: PoSummary) => number> = {
    age: (a, b) => b.createdAt.localeCompare(a.createdAt),
    status: (a, b) => rank(a.status) - rank(b.status),
    supplier: (a, b) => (a.supplierName ?? a.supplierDid).localeCompare(b.supplierName ?? b.supplierDid) || a.supplierDid.localeCompare(b.supplierDid),
    value: (a, b) => a.totalMinor - b.totalMinor,
  };
  const sign = sort.dir === "asc" ? 1 : -1;
  return list.map((po, i) => ({ po, i })).sort((x, y) => sign * cmp[sort.key](x.po, y.po) || x.i - y.i).map((x) => x.po);
}

/** The link for a column header: same column flips the direction, a new column starts ascending. */
export function sortHref(current: PoSort, key: SortKey, status: string | null): string {
  const dir: SortDir = current.key === key && current.dir === "asc" ? "desc" : "asc";
  const q = new URLSearchParams();
  if (status) q.set("status", status);
  q.set("sort", key);
  q.set("dir", dir);
  return `/hub/p2p?${q}`;
}

/** Money in minor units: "R 1 234.50" for rand, "USD 12.00" otherwise. */
export function money(minor: number, currency: string): string {
  if (currency === "ZAR") return rand(minor / 100);
  return `${currency} ${rand(minor / 100).slice(2)}`;
}

/** "did:key:z6Mkp…dvktH": enough to tell suppliers apart. The full DID is in the title. */
export function shortDid(did: string): string {
  return did.length <= 24 ? did : `${did.slice(0, 13)}…${did.slice(-5)}`;
}

export const STATUS_LABEL: Record<PoSummary["status"], string> = {
  draft: "Draft", pending: "Sent, waiting", acknowledged: "Acknowledged", received: "Received",
  invoiced: "Invoiced", paid: "Paid", cancelled: "Cancelled",
};

export const MATCH_LABEL: Record<PoLine["match"], { icon: string; text: string }> = {
  "not-invoiced": { icon: "–", text: "Not invoiced" },
  matched: { icon: "✓", text: "Matched" },
  exception: { icon: "!", text: "Mismatch" },
  resolved: { icon: "✓", text: "Accepted" },
};

export type DiffRow = { label: string; value: string; differs: boolean };

/** A match exception as three rows a person can read, with the row that differs marked. */
export function exceptionDiff(e: MatchExceptionView, currency: string): { title: string; rows: DiffRow[] } {
  if (e.field === "price") {
    return {
      title: `Unit price differs on ${e.sku}`,
      rows: [
        { label: "Order price", value: money(e.poValue, currency), differs: false },
        { label: `Invoice ${e.invoiceNumber} price`, value: money(e.invoiceValue, currency), differs: true },
      ],
    };
  }
  return {
    title: `Quantity differs on ${e.sku}`,
    rows: [
      { label: "Ordered", value: String(e.poValue), differs: false },
      { label: "Received", value: String(e.grnValue), differs: e.grnValue !== e.invoiceValue },
      { label: `Invoice ${e.invoiceNumber}`, value: String(e.invoiceValue), differs: true },
    ],
  };
}
