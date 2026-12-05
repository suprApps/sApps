// Supply-chain view helpers (TASK-UI-024): event names, Hub labels and the gap text. Pure, unit-tested.
import type { ShipmentSummary, TimelineStep } from "./services/domainApi.js";
import { shortDid } from "./p2pView.js";

export const EVENT_LABEL: Record<NonNullable<ShipmentSummary["latestKind"]>, string> = {
  dispatched: "Dispatched", in_transit: "In transit", received: "Received", exception: "Problem reported",
};

/** A Hub's name when this Hub knows it, else its short DID. */
export const hubLabel = (h: { did: string; name: string | null }): string => h.name ?? shortDid(h.did);

/** "Waiting for event #3", or "Waiting for events #3 to #7" for a run. */
export function gapLabel(step: Extract<TimelineStep, { kind: "gap" }>): string {
  return step.from === step.to ? `Waiting for event #${step.from}` : `Waiting for events #${step.from} to #${step.to}`;
}

/** "2026-11-04 08:00" (UTC), short and the same everywhere. */
export const when = (iso: string): string => (iso.length >= 16 ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso);
