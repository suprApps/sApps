// Money utility tests
import { describe, it, expect } from "vitest";
import { formatMoney, parseMoneyToMinor, allocateLargestRemainder } from "../src/money.js";

describe("formatMoney", () => {
  it("formats whole rand", () => {
    expect(formatMoney(100000n)).toBe("R1,000.00");
  });

  it("formats zero", () => {
    expect(formatMoney(0n)).toBe("R0.00");
  });

  it("formats negative", () => {
    expect(formatMoney(-15050n)).toBe("-R150.50");
  });

  it("formats small cents", () => {
    expect(formatMoney(1n)).toBe("R0.01");
  });
});

describe("parseMoneyToMinor", () => {
  it("parses plain integer", () => {
    expect(parseMoneyToMinor("14000")).toBe(1400000n);
  });

  it("parses with comma thousands", () => {
    expect(parseMoneyToMinor("1,400.50")).toBe(140050n);
  });

  it("parses with R prefix", () => {
    expect(parseMoneyToMinor("R14000")).toBe(1400000n);
  });

  it("throws on invalid", () => {
    expect(() => parseMoneyToMinor("abc")).toThrow();
  });
});

describe("allocateLargestRemainder", () => {
  it("distributes exactly with no rounding error", () => {
    const weights = [
      { id: "a", weight: 1n },
      { id: "b", weight: 1n },
      { id: "c", weight: 1n },
    ];
    const result = allocateLargestRemainder(weights, 10n);
    const total = result.reduce((s, r) => s + r.amountMinor, 0n);
    expect(total).toBe(10n);
  });

  it("handles zero total", () => {
    const weights = [{ id: "a", weight: 2n }, { id: "b", weight: 3n }];
    const result = allocateLargestRemainder(weights, 0n);
    expect(result.every((r) => r.amountMinor === 0n)).toBe(true);
  });
});
