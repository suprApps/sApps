// Hub state stores: TASK-UI-001 / UI-011.
// No direct DB access; all data arrives via the event bus / domain API.
// IndexedDB (idb-keyval) for UI prefs only.
import { derived, writable } from "svelte/store";
import type { Vertical, HubStatus } from "@sapps/shared-schemas";

export const currentVertical = writable<Vertical>("Reseller");
export const hubStatus = writable<HubStatus>("draft");
export const hubName = writable<string>("");
/** How the Hub's node sees the network: `island` when no peer is reachable. */
export const networkMode = writable<"online" | "island">("online");
export const isOnline = derived(networkMode, (m) => m === "online");
export const syncStatus = writable<"synced" | "pending" | "conflict">("synced");
/** Outbound B2B messages waiting for a peer. */
export const queuedCount = writable<number>(0);
/** A suspended Hub is read-only: create and edit controls are disabled. */
export const readOnly = derived(hubStatus, (s) => s !== "active");
