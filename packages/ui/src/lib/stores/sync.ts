// Sync stores (TASK-UI-003). Network mode, queue size and the sync badge live in hub.ts (UI-001/011);
// this file adds the state of the live event stream that keeps them current (busSubscriber.ts).
import { writable } from "svelte/store";

/** connecting: opening the stream; live: events arrive; down: lost, retrying (status is polled meanwhile). */
export const eventStream = writable<"connecting" | "live" | "down">("connecting");

/** When the last event arrived (Unix ms), or null before the first. */
export const lastEventAt = writable<number | null>(null);
