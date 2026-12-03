// Seat pricing unit tests — TASK-TEN-012 verification criteria
import { describe, it, expect } from "vitest";
import { seatBlocksBilled, monthlyChargeZAR, checkSeatCapacity } from "../src/billing/seats.js";

describe("seat pricing", () => {
  // Canonical cases from Hub Tenancy spec
  it("1 user = 1 block = R100", () => {
    expect(seatBlocksBilled(1)).toBe(1);
    expect(monthlyChargeZAR(1)).toBe(100);
  });

  it("5 users = 1 block = R100", () => {
    expect(seatBlocksBilled(5)).toBe(1);
    expect(monthlyChargeZAR(5)).toBe(100);
  });

  it("6 users = 2 blocks = R200", () => {
    expect(seatBlocksBilled(6)).toBe(2);
    expect(monthlyChargeZAR(6)).toBe(200);
  });

  it("10 users = 2 blocks = R200", () => {
    expect(seatBlocksBilled(10)).toBe(2);
    expect(monthlyChargeZAR(10)).toBe(200);
  });

  it("11 users = 3 blocks = R300", () => {
    expect(seatBlocksBilled(11)).toBe(3);
    expect(monthlyChargeZAR(11)).toBe(300);
  });

  it("0 users = 0 blocks = R0", () => {
    expect(seatBlocksBilled(0)).toBe(0);
    expect(monthlyChargeZAR(0)).toBe(0);
  });
});

describe("seat capacity check", () => {
  it("allows adding a user within block", () => {
    const result = checkSeatCapacity(4, 1);
    expect(result.allowed).toBe(true);
  });

  it("allows adding to exactly fill a block", () => {
    const result = checkSeatCapacity(4, 1, 1);
    expect(result.allowed).toBe(true);
  });

  it("rejects adding one user beyond purchased block", () => {
    const result = checkSeatCapacity(5, 1);
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.code).toBe("SeatLimitExceeded");
    }
  });

  it("allows filling second block", () => {
    const result = checkSeatCapacity(5, 2, 1);
    expect(result.allowed).toBe(true);
  });

  it("rejects exceeding second block", () => {
    const result = checkSeatCapacity(10, 2);
    expect(result.allowed).toBe(false);
  });
});
