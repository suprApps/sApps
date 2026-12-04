// Offline action queue: TASK-UI-002.
//
// An action the user takes while the Hub is offline is kept in IndexedDB (idb-keyval) until it can be
// sent, so it survives a reload or a closed tab. Actions are plain, validated data: a kind and a
// payload; never credentials. `pendingActions` holds the count for the queue counter.
import { createStore, del, entries, set } from "idb-keyval";
import { writable } from "svelte/store";
import { z } from "zod";

export const QueuedActionSchema = z.strictObject({
  id: z.string().min(1).max(64),
  kind: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  payload: z.record(z.string(), z.unknown()),
  queuedAt: z.iso.datetime(),
});
export type QueuedAction = z.infer<typeof QueuedActionSchema>;

/** Where actions are kept. IndexedDB in the browser; a Map in unit tests. */
export type QueueStorage = {
  put(id: string, value: QueuedAction): Promise<void>;
  remove(id: string): Promise<void>;
  all(): Promise<Array<[string, unknown]>>;
};

export function indexedDbStorage(): QueueStorage {
  const store = createStore("sapps-offline", "actions");
  return {
    put: (id, value) => set(id, value, store),
    remove: (id) => del(id, store),
    all: async () => (await entries(store)).map(([k, v]) => [String(k), v] as [string, unknown]),
  };
}

export function memoryStorage(): QueueStorage {
  const m = new Map<string, unknown>();
  return {
    put: async (id, value) => void m.set(id, value),
    remove: async (id) => void m.delete(id),
    all: async () => [...m.entries()],
  };
}

export const MAX_QUEUED = 500;

export class OfflineQueueFull extends Error {
  constructor() {
    super("OfflineQueueFull: too many actions are waiting; reconnect to send them");
    this.name = "OfflineQueueFull";
  }
}

export type OfflineQueue = {
  enqueue(kind: string, payload: Record<string, unknown>): Promise<QueuedAction>;
  /** Oldest first. Rows that are not valid actions are dropped. */
  list(): Promise<QueuedAction[]>;
  remove(id: string): Promise<void>;
  /** Re-read the count from storage (after a reload). */
  refresh(): Promise<number>;
};

export const pendingActions = writable(0);

export function createOfflineQueue(storage: QueueStorage, opts: { now?: () => Date; newId?: () => string } = {}): OfflineQueue {
  const now = opts.now ?? (() => new Date());
  const newId = opts.newId ?? (() => crypto.randomUUID());

  async function list(): Promise<QueuedAction[]> {
    const valid: QueuedAction[] = [];
    for (const [id, value] of await storage.all()) {
      const parsed = QueuedActionSchema.safeParse(value);
      if (parsed.success && parsed.data.id === id) valid.push(parsed.data);
      else await storage.remove(id);
    }
    return valid.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt) || a.id.localeCompare(b.id));
  }

  async function refresh(): Promise<number> {
    const n = (await list()).length;
    pendingActions.set(n);
    return n;
  }

  return {
    async enqueue(kind, payload) {
      if ((await list()).length >= MAX_QUEUED) throw new OfflineQueueFull();
      const action = QueuedActionSchema.parse({ id: newId(), kind, payload, queuedAt: now().toISOString() });
      await storage.put(action.id, action);
      await refresh();
      return action;
    },
    list,
    async remove(id) {
      await storage.remove(id);
      await refresh();
    },
    refresh,
  };
}

let browserQueue: OfflineQueue | null = null;
/** The app's queue, on IndexedDB. Created on first use, in the browser only. */
export function offlineQueue(): OfflineQueue {
  browserQueue ??= createOfflineQueue(indexedDbStorage());
  return browserQueue;
}
