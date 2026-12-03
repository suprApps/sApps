// O2C FSM tests — TASK-ERP-031 verification criteria
// Ported and validated from daup-trade domain/fsm.ts
import { describe, it, expect } from "vitest";
import { evaluateTransition } from "../src/order-to-cash/fsm.js";

describe("O2C state machine", () => {
  it("toHub can accept an open order", () => {
    const r = evaluateTransition("open", "accepted", "toHub");
    expect(r.ok).toBe(true);
  });

  it("fromHub cannot accept their own order", () => {
    const r = evaluateTransition("open", "accepted", "fromHub");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("ROLE_NOT_ALLOWED");
  });

  it("toHub can open negotiation", () => {
    const r = evaluateTransition("open", "negotiating", "toHub");
    expect(r.ok).toBe(true);
  });

  it("fromHub can confirm acceptance after negotiation", () => {
    const r = evaluateTransition("negotiating", "accepted", "fromHub");
    expect(r.ok).toBe(true);
  });

  it("fromHub moves to preparation after acceptance", () => {
    const r = evaluateTransition("accepted", "preparation", "fromHub");
    expect(r.ok).toBe(true);
  });

  it("quality check → in_transit by fromHub", () => {
    const r = evaluateTransition("quality_check", "in_transit", "fromHub");
    expect(r.ok).toBe(true);
  });

  it("toHub confirms receipt", () => {
    const r = evaluateTransition("in_transit", "received", "toHub");
    expect(r.ok).toBe(true);
  });

  it("system marks settlement complete", () => {
    const r = evaluateTransition("settlement", "complete", "system");
    expect(r.ok).toBe(true);
  });

  it("invalid skip from open to complete is rejected", () => {
    const r = evaluateTransition("open", "complete", "toHub");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("INVALID_TRANSITION");
  });

  it("both parties can cancel an open order", () => {
    expect(evaluateTransition("open", "cancelled", "fromHub").ok).toBe(true);
    expect(evaluateTransition("open", "cancelled", "toHub").ok).toBe(true);
  });
});
