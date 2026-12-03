// Hub state stores — TASK-UI-001
// No direct DB access; all data arrives via event bus / domain API.
// IndexedDB (idb-keyval) for UI prefs only.
import { writable } from "svelte/store";
import type { Vertical, HubStatus } from "@sapps/shared-schemas";

export const currentVertical = writable<Vertical>("Reseller");
export const hubStatus = writable<HubStatus>("draft");
export const isOnline = writable<boolean>(true);
export const syncStatus = writable<"synced" | "pending" | "conflict">("synced");
