// Hub lifecycle FSM tests — TASK-TEN-010 verification criteria
import { describe, it, expect } from "vitest";
import { evaluateHubTransition } from "../src/lifecycle/fsm.js";

describe("hub lifecycle transitions", () => {
  it("draft → active is valid", () => {
    const r = evaluateHubTransition("draft", "active");
    expect(r.ok).toBe(true);
  });

  it("active → suspended is valid", () => {
    const r = evaluateHubTransition("active", "suspended");
    expect(r.ok).toBe(true);
  });

  it("suspended → active is valid (resolve suspension)", () => {
    const r = evaluateHubTransition("suspended", "active");
    expect(r.ok).toBe(true);
  });

  it("active → terminated is valid", () => {
    const r = evaluateHubTransition("active", "terminated");
    expect(r.ok).toBe(true);
  });

  // Invalid transitions
  it("terminated → active is rejected", () => {
    const r = evaluateHubTransition("terminated", "active");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("INVALID_TRANSITION");
  });

  it("draft → suspended is rejected", () => {
    const r = evaluateHubTransition("draft", "suspended");
    expect(r.ok).toBe(false);
  });

  it("terminated → suspended is rejected", () => {
    const r = evaluateHubTransition("terminated", "suspended");
    expect(r.ok).toBe(false);
  });
});
