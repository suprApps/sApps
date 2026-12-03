// Hub lifecycle state machine — TASK-TEN-010
// Replaces: daup Hub status boolean `active` flag
// States: draft → active → suspended → terminated
// Salvage pattern: daup-duidelik dispatch pattern adapted for Hub lifecycle

import { VALID_TRANSITIONS, type HubStatus } from "@sapps/shared-schemas";

export type LifecycleResult =
  | { ok: true;  newStatus: HubStatus }
  | { ok: false; code: "INVALID_TRANSITION"; message: string };

/** Pure transition evaluator. Requires online Seednode ACK for
 *  seat/vertical config changes (enforced at service layer, not here). */
export function evaluateHubTransition(
  current: HubStatus,
  target: HubStatus
): LifecycleResult {
  const allowed = VALID_TRANSITIONS[current];
  if (!allowed.includes(target)) {
    return {
      ok: false,
      code: "INVALID_TRANSITION",
      message: `Cannot transition Hub from '${current}' to '${target}'`,
    };
  }
  return { ok: true, newStatus: target };
}
