// TASK-UI-002: the offline action queue (memory storage here; IndexedDB in e2e/pwa.spec.ts).
import { describe, expect, it } from "vitest";
import { get } from "svelte/store";
import { createOfflineQueue, memoryStorage, pendingActions, OfflineQueueFull, MAX_QUEUED } from "../src/lib/services/offlineQueue.js";

let n = 0;
const queue = (storage = memoryStorage()) => {
  let t = Date.parse("2026-12-01T10:00:00.000Z");
  return { storage, q: createOfflineQueue(storage, { now: () => new Date((t += 1000)), newId: () => `a${++n}` }) };
};

describe("offline queue", () => {
  it("keeps actions in order and counts them", async () => {
    const { q } = queue();
    await q.enqueue("draft_purchase_order", { sku: "STEEL" });
    await q.enqueue("create_sales_order", { sku: "CHAIR" });
    expect((await q.list()).map((a) => a.kind)).toEqual(["draft_purchase_order", "create_sales_order"]);
    expect(get(pendingActions)).toBe(2);
  });

  it("survives a new queue on the same storage (a reload)", async () => {
    const { q, storage } = queue();
    await q.enqueue("draft_purchase_order", { sku: "STEEL" });
    const again = createOfflineQueue(storage);
    expect(await again.refresh()).toBe(1);
    expect((await again.list())[0]).toMatchObject({ kind: "draft_purchase_order", payload: { sku: "STEEL" } });
  });

  it("remove takes one action out", async () => {
    const { q } = queue();
    const a = await q.enqueue("x", {});
    await q.enqueue("y", {});
    await q.remove(a.id);
    expect((await q.list()).map((x) => x.kind)).toEqual(["y"]);
    expect(get(pendingActions)).toBe(1);
  });

  it("refuses a bad kind or payload, and drops stored rows that are not actions", async () => {
    const { q, storage } = queue();
    await expect(q.enqueue("Drop Tables", {})).rejects.toThrow();
    await expect(q.enqueue("x", "nope" as never)).rejects.toThrow();
    await storage.put("junk", { id: "junk", kind: "x" } as never);
    await storage.put("mismatch", { id: "other", kind: "x", payload: {}, queuedAt: "2026-12-01T10:00:00.000Z" });
    expect(await q.list()).toEqual([]);
    expect(await storage.all()).toEqual([]);
  });

  it("stops at MAX_QUEUED", async () => {
    const { q } = queue();
    for (let i = 0; i < MAX_QUEUED; i++) await q.enqueue("x", { i });
    await expect(q.enqueue("x", {})).rejects.toThrow(OfflineQueueFull);
  });
});
