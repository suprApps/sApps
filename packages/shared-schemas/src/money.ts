// Shared money utilities — ported from daup-property/src/domain/money.ts
// Source: daup audit Phase 2, priority-2 salvage.
// All ERP modules use ZAR BigInt minor-unit amounts.
// TASK-ERP-001 (shared utilities)

/** Format a ZAR minor-unit amount as a display string, e.g. 150050n → "R1,500.50" */
export function formatMoney(minor: bigint, currency = "ZAR"): string {
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const whole = abs / 100n;
  const cents = (abs % 100n).toString().padStart(2, "0");
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const symbol = currency === "ZAR" ? "R" : `${currency} `;
  return `${negative ? "-" : ""}${symbol}${grouped}.${cents}`;
}

/** Parse a rand string like "1 400.50" or "R1,400" or "14000" into minor units (BigInt). */
export function parseMoneyToMinor(input: string): bigint {
  const cleaned = input.trim().replace(/[R\s,_]/g, "");
  if (!/^-?\d+(\.\d{1,2})?$/.test(cleaned)) {
    throw new Error("Enter an amount like 14000.00");
  }
  const negative = cleaned.startsWith("-");
  const [whole, frac = ""] = cleaned.replace("-", "").split(".");
  const cents = (frac + "00").slice(0, 2);
  const minor = BigInt(whole ?? "0") * 100n + BigInt(cents);
  return negative ? -minor : minor;
}

/** Largest-remainder pro-rata split — from daup-property/src/domain/split.ts.
 *  Distributes `total` across `weights` with no rounding error. */
export function allocateLargestRemainder(
  weights: { id: string; weight: bigint }[],
  total: bigint
): { id: string; amountMinor: bigint }[] {
  if (total === 0n) return weights.map((w) => ({ id: w.id, amountMinor: 0n }));
  const weightSum = weights.reduce((s, w) => s + w.weight, 0n);
  if (weightSum === 0n) return weights.map((w) => ({ id: w.id, amountMinor: 0n }));

  // Compute floor amounts and remainders
  const parts = weights.map((w) => {
    const exact = w.weight * total;
    const floor = exact / weightSum;
    const remainder = exact % weightSum;
    return { id: w.id, floor, remainder };
  });

  const floorSum = parts.reduce((s, p) => s + p.floor, 0n);
  let leftover = total - floorSum;

  // Award leftover cents to those with the largest remainders
  const sorted = [...parts].sort((a, b) =>
    b.remainder > a.remainder ? 1 : b.remainder < a.remainder ? -1 : 0
  );
  const awards = new Map<string, bigint>();
  for (const p of sorted) {
    if (leftover <= 0n) break;
    awards.set(p.id, 1n);
    leftover -= 1n;
  }

  return parts.map((p) => ({
    id: p.id,
    amountMinor: p.floor + (awards.get(p.id) ?? 0n),
  }));
}
