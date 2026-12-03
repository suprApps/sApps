// Date helpers — ported from daup-property/src/domain/dates.ts
// TASK-ERP-001 (shared utilities, priority-3 salvage)

/** All ISO-8601 days in a given month, e.g. "2024-01" → ["2024-01-01", ..., "2024-01-31"] */
export function daysInMonth(month: string): string[] {
  const [yearStr, monthStr] = month.split("-");
  const year = Number(yearStr);
  const mo = Number(monthStr);
  const count = new Date(year, mo, 0).getDate();
  return Array.from({ length: count }, (_, i) => {
    const d = String(i + 1).padStart(2, "0");
    return `${year}-${monthStr}-${d}`;
  });
}

/** Extract the YYYY-MM portion of an ISO date string. */
export function monthOf(isoDate: string): string {
  return isoDate.slice(0, 7);
}

/** All months from startMonth (inclusive) to endMonth (inclusive), in order. */
export function monthsBetween(startMonth: string, endMonth: string): string[] {
  const months: string[] = [];
  let [year, mo] = startMonth.split("-").map(Number) as [number, number];
  const [endYear, endMo] = endMonth.split("-").map(Number) as [number, number];
  while (year < endYear || (year === endYear && mo <= endMo)) {
    months.push(`${year}-${String(mo).padStart(2, "0")}`);
    mo++;
    if (mo > 12) { mo = 1; year++; }
  }
  return months;
}

/** Format an ISO date string as a human-readable label, e.g. "2024-03-15" → "15 Mar 2024" */
export function formatDay(iso: string): string {
  const [y, m, d] = iso.split("-");
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  return `${Number(d)} ${months[Number(m) - 1]} ${y}`;
}
