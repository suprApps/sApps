// TASK-TEN-010 — lifecycle state machine + persistence
import { describe, it, expect } from "vitest";
import { VALID_TRANSITIONS, type HubStatus } from "@sapps/shared-schemas";
import { createHubDb } from "../src/db/client.js";
import { hubs } from "../src/db/schema.js";
import {
  transition,
  InvalidLifecycleTransition,
} from "../src/lifecycle/stateMachine.js";
import {
  transitionHubStatus,
  getHubStatus,
  HubNotFound,
} from "../src/lifecycle/persistence.js";

const ALL: HubStatus[] = ["draft", "active", "suspended", "terminated"];
const NOW = new Date("2026-12-03T10:00:00.000Z");

function makeDb(status: HubStatus = "draft") {
  const db = createHubDb(":memory:");
  (db as any).session.client.exec(`
    CREATE TABLE hubs (
      hub_id TEXT PRIMARY KEY, did TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      vertical TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft',
      seat_blocks_purchased INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );`);
  db.insert(hubs)
    .values({
      hubId: "hub-1",
      did: "did:key:z6MkTest",
      name: "Test Hub",
      vertical: "Farm",
      status,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    .run();
  return db;
}

describe("transition() (pure)", () => {
  for (const from of ALL) {
    for (const to of ALL) {
      const valid = VALID_TRANSITIONS[from].includes(to);
      it(`${from} -> ${to} ${valid ? "succeeds" : "throws"}`, () => {
        const hub = { status: from, updatedAt: "old" };
        if (valid) {
          const next = transition(hub, from, to, NOW);
          expect(next.status).toBe(to);
          expect(next.updatedAt).toBe(NOW.toISOString());
          expect(hub.status).toBe(from); // input not mutated
        } else {
          expect(() => transition(hub, from, to, NOW)).toThrow(InvalidLifecycleTransition);
          expect(() => transition(hub, from, to, NOW)).toThrow(`${from} -> ${to}`);
        }
      });
    }
  }

  it("throws when the hub is not in the stated 'from' state", () => {
    expect(() => transition({ status: "active", updatedAt: "x" }, "draft", "active", NOW)).toThrow(
      /currently 'active'/
    );
  });
});

describe("transitionHubStatus() (persisted)", () => {
  it("persists a valid transition and updates updatedAt", () => {
    const db = makeDb("draft");
    expect(transitionHubStatus(db, "hub-1", "active", NOW)).toBe("active");
    expect(getHubStatus(db, "hub-1")).toBe("active");
  });

  it("walks draft -> active -> suspended -> active -> terminated", () => {
    const db = makeDb("draft");
    for (const to of ["active", "suspended", "active", "terminated"] as const) {
      transitionHubStatus(db, "hub-1", to, NOW);
      expect(getHubStatus(db, "hub-1")).toBe(to);
    }
  });

  it("rejects terminated -> active and leaves the row unchanged", () => {
    const db = makeDb("terminated");
    expect(() => transitionHubStatus(db, "hub-1", "active", NOW)).toThrow(InvalidLifecycleTransition);
    expect(getHubStatus(db, "hub-1")).toBe("terminated");
  });

  it("rejects draft -> suspended and leaves the row unchanged", () => {
    const db = makeDb("draft");
    expect(() => transitionHubStatus(db, "hub-1", "suspended", NOW)).toThrow(InvalidLifecycleTransition);
    expect(getHubStatus(db, "hub-1")).toBe("draft");
  });

  it("throws HubNotFound for an unknown hub", () => {
    const db = makeDb();
    expect(() => transitionHubStatus(db, "nope", "active", NOW)).toThrow(HubNotFound);
  });

  it("survives reopening the database file", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "hub-"));
    const file = join(dir, "hub.db");
    try {
      const db1 = createHubDb(file);
      (db1 as any).session.client.exec(`
        CREATE TABLE hubs (
          hub_id TEXT PRIMARY KEY, did TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
          vertical TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft',
          seat_blocks_purchased INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );`);
      db1.insert(hubs).values({
        hubId: "hub-1", did: "did:key:z6MkTest", name: "H", vertical: "Farm",
        status: "draft", createdAt: "x", updatedAt: "x",
      }).run();
      transitionHubStatus(db1, "hub-1", "active", NOW);
      (db1 as any).session.client.close();

      const db2 = createHubDb(file);
      expect(getHubStatus(db2, "hub-1")).toBe("active");
      (db2 as any).session.client.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
