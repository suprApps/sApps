// TASK-TEN-013 — async seat block unlock (mocked Seednode)
import { describe, it, expect, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createHubDb } from "../src/db/client.js";
import { hubs, seatPurchaseEvents } from "../src/db/schema.js";
import {
  purchaseSeatBlock,
  failStalePendingPurchases,
  SeatUnlockFailed,
  type SeednodeAckFn,
} from "../src/billing/seatPurchase.js";
import { inviteUser, HubNotWritable } from "../src/seats/service.js";
import { SeatLimitExceeded } from "../src/seats/enforcement.js";
import { HubNotFound } from "../src/lifecycle/persistence.js";

function makeDb(status = "active", blocks = 0) {
  const db = createHubDb(":memory:");
  (db as any).session.client.exec(`
    CREATE TABLE hubs (
      hub_id TEXT PRIMARY KEY, did TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      vertical TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft',
      seat_blocks_purchased INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE hub_users (
      did TEXT PRIMARY KEY, hub_id TEXT NOT NULL REFERENCES hubs(hub_id),
      name TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      bootstrap INTEGER NOT NULL DEFAULT 0, added_at TEXT NOT NULL, deactivated_at TEXT
    );
    CREATE TABLE seat_purchase_events (
      id TEXT PRIMARY KEY, hub_id TEXT NOT NULL REFERENCES hubs(hub_id),
      blocks_added INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      emitted_at TEXT NOT NULL, acked_at TEXT
    );`);
  db.insert(hubs).values({
    hubId: "h1", did: "did:key:z6MkHub", name: "Hub", vertical: "Farm", status,
    seatBlocksPurchased: blocks, createdAt: "x", updatedAt: "x",
  }).run();
  return db;
}

const blocksOf = (db: ReturnType<typeof makeDb>) =>
  db.select().from(hubs).where(eq(hubs.hubId, "h1")).get()!.seatBlocksPurchased;
const purchases = (db: ReturnType<typeof makeDb>) => db.select().from(seatPurchaseEvents).all();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("failStalePendingPurchases (startup job)", () => {
  const seed = (db: ReturnType<typeof makeDb>, id: string, status: string, emittedAt: string) =>
    db.insert(seatPurchaseEvents)
      .values({ id, hubId: "h1", blocksAdded: 1, status, emittedAt })
      .run();
  const statusOf = (db: ReturnType<typeof makeDb>, id: string) =>
    purchases(db).find((p) => p.id === id)!.status;

  it("fails orphaned pending rows and adds no seats", () => {
    const db = makeDb();
    seed(db, "a", "pending", "2026-12-03T08:00:00.000Z");
    seed(db, "b", "pending", "2026-12-03T09:00:00.000Z");

    const n = failStalePendingPurchases(db, { now: new Date("2026-12-03T10:00:00.000Z") });

    expect(n).toBe(2);
    expect(statusOf(db, "a")).toBe("failed");
    expect(statusOf(db, "b")).toBe("failed");
    expect(blocksOf(db)).toBe(0);
  });

  it("leaves acked and failed rows alone", () => {
    const db = makeDb();
    seed(db, "a", "acked", "2026-12-03T08:00:00.000Z");
    seed(db, "f", "failed", "2026-12-03T08:00:00.000Z");
    expect(failStalePendingPurchases(db, { now: new Date("2026-12-03T10:00:00.000Z") })).toBe(0);
    expect(statusOf(db, "a")).toBe("acked");
  });

  it("respects olderThanMs: newer pending rows survive", () => {
    const db = makeDb();
    seed(db, "old", "pending", "2026-12-03T08:00:00.000Z");
    seed(db, "new", "pending", "2026-12-03T09:59:50.000Z");
    const n = failStalePendingPurchases(db, {
      olderThanMs: 60_000,
      now: new Date("2026-12-03T10:00:00.000Z"),
    });
    expect(n).toBe(1);
    expect(statusOf(db, "old")).toBe("failed");
    expect(statusOf(db, "new")).toBe("pending");
  });

  it("is idempotent", () => {
    const db = makeDb();
    seed(db, "a", "pending", "2026-12-03T08:00:00.000Z");
    const now = new Date("2026-12-03T10:00:00.000Z");
    expect(failStalePendingPurchases(db, { now })).toBe(1);
    expect(failStalePendingPurchases(db, { now })).toBe(0);
  });
});

describe("TEN-013 purchaseSeatBlock", () => {
  it("ACK arrives: block added, row acked, SeatBlockUnlocked emitted", async () => {
    const db = makeDb();
    const emit = vi.fn();
    const ack: SeednodeAckFn = async () => { await sleep(5); };

    const result = await purchaseSeatBlock(db, "h1", { requestAck: ack, bus: { emit }, newId: () => "p1" });

    expect(result).toEqual({ hubId: "h1", purchaseId: "p1", seatBlocksPurchased: 1 });
    expect(blocksOf(db)).toBe(1);
    expect(purchases(db)).toHaveLength(1);
    expect(purchases(db)[0]!.status).toBe("acked");
    expect(purchases(db)[0]!.ackedAt).not.toBeNull();
    expect(emit).toHaveBeenCalledWith("SeatBlockUnlocked", result);
  });

  it("no optimistic unlock: while the ACK is outstanding the row is pending and seats are unchanged", async () => {
    const db = makeDb();
    let seenDuring: { blocks: number; status: string } | undefined;
    const ack: SeednodeAckFn = async () => {
      seenDuring = { blocks: blocksOf(db), status: purchases(db)[0]!.status };
      await sleep(5);
    };
    await purchaseSeatBlock(db, "h1", { requestAck: ack });
    expect(seenDuring).toEqual({ blocks: 0, status: "pending" });
  });

  it("ACK delayed past the timeout: no seats added, row failed, error thrown, no event", async () => {
    const db = makeDb();
    const emit = vi.fn();
    let aborted = false;
    const slowAck: SeednodeAckFn = (_req, signal) =>
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => { aborted = true; });
        setTimeout(resolve, 80); // ACK arrives late
      });

    await expect(
      purchaseSeatBlock(db, "h1", { requestAck: slowAck, timeoutMs: 20, bus: { emit } })
    ).rejects.toMatchObject({ name: "SeatUnlockFailed", reason: "timeout" });

    await sleep(120); // let the late ACK resolve
    expect(aborted).toBe(true);
    expect(blocksOf(db)).toBe(0);
    expect(purchases(db)[0]!.status).toBe("failed");
    expect(emit).not.toHaveBeenCalled();
  });

  it("Seednode rejects: no seats added, row failed, cause kept", async () => {
    const db = makeDb();
    const boom = new Error("seednode 503");
    const err = await purchaseSeatBlock(db, "h1", {
      requestAck: async () => { throw boom; },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(SeatUnlockFailed);
    expect(err.reason).toBe("rejected");
    expect(err.cause).toBe(boom);
    expect(blocksOf(db)).toBe(0);
    expect(purchases(db)[0]!.status).toBe("failed");
  });

  it("each acknowledged purchase adds exactly one block", async () => {
    const db = makeDb("active", 1);
    await purchaseSeatBlock(db, "h1", { requestAck: async () => {} });
    await purchaseSeatBlock(db, "h1", { requestAck: async () => {} });
    expect(blocksOf(db)).toBe(3);
    expect(purchases(db)).toHaveLength(2);
  });

  it("sends the purchase id and hub id to the Seednode", async () => {
    const db = makeDb();
    const ack = vi.fn(async () => {});
    await purchaseSeatBlock(db, "h1", { requestAck: ack, newId: () => "p-xyz" });
    expect(ack.mock.calls[0]![0]).toEqual({ purchaseId: "p-xyz", hubId: "h1", blocks: 1 });
  });

  it("seats stay locked until the ACK: invite fails before, succeeds after", async () => {
    const db = makeDb();
    const user = { did: "did:key:z6MkU1", name: "U", role: "staff" as const };
    expect(() => inviteUser(db, "h1", user)).toThrow(SeatLimitExceeded);

    await expect(
      purchaseSeatBlock(db, "h1", { requestAck: async () => { throw new Error("x"); } })
    ).rejects.toThrow(SeatUnlockFailed);
    expect(() => inviteUser(db, "h1", user)).toThrow(SeatLimitExceeded);

    await purchaseSeatBlock(db, "h1", { requestAck: async () => {} });
    expect(() => inviteUser(db, "h1", user)).not.toThrow();
  });

  it("refuses unknown, suspended and terminated hubs without calling the Seednode", async () => {
    const ack = vi.fn(async () => {});
    await expect(purchaseSeatBlock(makeDb(), "nope", { requestAck: ack })).rejects.toThrow(HubNotFound);
    await expect(purchaseSeatBlock(makeDb("suspended"), "h1", { requestAck: ack })).rejects.toThrow(HubNotWritable);
    await expect(purchaseSeatBlock(makeDb("terminated"), "h1", { requestAck: ack })).rejects.toThrow(HubNotWritable);
    expect(ack).not.toHaveBeenCalled();
  });
});
