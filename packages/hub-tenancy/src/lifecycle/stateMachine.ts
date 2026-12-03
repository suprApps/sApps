// Hub lifecycle transition guard — TASK-TEN-010
// Pure: same inputs, same outputs, no I/O.

import { VALID_TRANSITIONS, type HubStatus } from "@sapps/shared-schemas";

export class InvalidLifecycleTransition extends Error {
  constructor(
    public readonly from: HubStatus,
    public readonly to: HubStatus,
    detail?: string
  ) {
    super(
      `InvalidLifecycleTransition: ${from} -> ${to}${detail ? ` (${detail})` : ""}`
    );
    this.name = "InvalidLifecycleTransition";
  }
}

export type HubLifecycleState = { status: HubStatus; updatedAt: string };

/**
 * Move a hub from `from` to `to`.
 * Throws InvalidLifecycleTransition when the hub is not currently in `from`
 * or when the edge is not in VALID_TRANSITIONS.
 */
export function transition<T extends HubLifecycleState>(
  hub: T,
  from: HubStatus,
  to: HubStatus,
  now: Date
): T {
  if (hub.status !== from) {
    throw new InvalidLifecycleTransition(from, to, `hub is currently '${hub.status}'`);
  }
  if (!VALID_TRANSITIONS[from].includes(to)) {
    throw new InvalidLifecycleTransition(from, to);
  }
  return { ...hub, status: to, updatedAt: now.toISOString() };
}
