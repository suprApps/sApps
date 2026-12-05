// Owner menu form helpers (TASK-UI-031). Pure, unit-tested.

/** "65", "65.5", "65.50", "R 1 234.50" -> minor units; null for anything else (no negatives, max R 100 000). */
export function randToMinor(text: string): number | null {
  const t = text.trim().replace(/^R\s*/i, "").replace(/[\s\u00a0]/g, "").replace(",", ".");
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(t)) return null;
  const [whole, frac = ""] = t.split(".");
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  return minor <= 10_000_000 ? minor : null;
}

/** minor units -> "65.00" for an input field. */
export const minorToInput = (minor: number): string => (minor / 100).toFixed(2);
