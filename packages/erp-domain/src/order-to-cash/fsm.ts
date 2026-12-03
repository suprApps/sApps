// Order-to-Cash FSM — ported from daup-trade/src/domain/fsm.ts
// Disposition: SALVAGE DIRECTLY — pure TypeScript, zero I/O
// Rename: demand_peer → fromHub, supply_peer → toHub
// TASK-ERP-031

export type O2CStatus =
  | "open"
  | "negotiating"
  | "accepted"
  | "preparation"
  | "quality_check"
  | "in_transit"
  | "received"
  | "settlement"
  | "complete"
  | "cancelled";

export type O2CRole = "fromHub" | "toHub" | "system";

export interface O2CTransitionRule {
  from: O2CStatus;
  to: O2CStatus;
  allowedRoles: O2CRole[];
  description: string;
}

/** Canonical state machine rules — rename from daup demand_peer/supply_peer */
export const TRANSITION_RULES: O2CTransitionRule[] = [
  { from: "open",         to: "negotiating",  allowedRoles: ["toHub"],    description: "Buyer reviews and opens negotiation" },
  { from: "open",         to: "accepted",     allowedRoles: ["toHub"],    description: "Buyer accepts immediately" },
  { from: "open",         to: "cancelled",    allowedRoles: ["fromHub", "toHub"], description: "Either party cancels before acceptance" },
  { from: "negotiating",  to: "accepted",     allowedRoles: ["fromHub"],  description: "Seller accepts the negotiated terms" },
  { from: "negotiating",  to: "cancelled",    allowedRoles: ["fromHub", "toHub"], description: "Negotiation fails" },
  { from: "accepted",     to: "preparation",  allowedRoles: ["fromHub"],  description: "Seller begins preparation" },
  { from: "preparation",  to: "quality_check",allowedRoles: ["fromHub"],  description: "Ready for quality gate" },
  { from: "preparation",  to: "cancelled",    allowedRoles: ["fromHub"],  description: "Cancelled during prep" },
  { from: "quality_check",to: "in_transit",   allowedRoles: ["fromHub"],  description: "Quality passed; dispatched" },
  { from: "quality_check",to: "preparation",  allowedRoles: ["fromHub"],  description: "Quality failed; return to prep" },
  { from: "in_transit",   to: "received",     allowedRoles: ["toHub"],    description: "Buyer confirms receipt" },
  { from: "received",     to: "settlement",   allowedRoles: ["toHub"],    description: "Buyer initiates payment" },
  { from: "settlement",   to: "complete",     allowedRoles: ["system"],   description: "Payment confirmed" },
];

export type TransitionResult =
  | { ok: true;  newStatus: O2CStatus }
  | { ok: false; code: "INVALID_TRANSITION" | "ROLE_NOT_ALLOWED"; message: string };

/** Pure transition evaluator — same input → same output, no I/O.
 *  Ported from daup-trade evaluateTransition; rename actor labels only. */
export function evaluateTransition(
  currentStatus: O2CStatus,
  targetStatus: O2CStatus,
  actorRole: O2CRole
): TransitionResult {
  const rule = TRANSITION_RULES.find(
    (r) => r.from === currentStatus && r.to === targetStatus
  );
  if (!rule) {
    return {
      ok: false,
      code: "INVALID_TRANSITION",
      message: `No transition from '${currentStatus}' to '${targetStatus}'`,
    };
  }
  if (!rule.allowedRoles.includes(actorRole)) {
    return {
      ok: false,
      code: "ROLE_NOT_ALLOWED",
      message: `Role '${actorRole}' cannot transition from '${currentStatus}' to '${targetStatus}'`,
    };
  }
  return { ok: true, newStatus: targetStatus };
}
