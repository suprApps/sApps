// Migration 0015 rebuilds guest_orders: a guest order made before it must survive, with no status token.
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(__dirname, "..", "drizzle");
const run = (db: Database.Database, file: string) => {
  for (const stmt of readFileSync(join(DIR, file), "utf8").split("--> statement-breakpoint")) if (stmt.trim()) db.exec(stmt);
};

describe("migration 0015", () => {
  it("keeps existing guest orders; the new columns start empty", () => {
    const db = new Database(":memory:");
    const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
    for (const f of files.filter((f) => f < "0015")) run(db, f);
    db.prepare("INSERT INTO sales_orders (id, hub_id, customer_ref, variant, status, currency, total_minor, created_at, updated_at) VALUES ('o1','cafe','EO-222222','Standard','draft','ZAR',100,'t','t')").run();
    db.prepare("INSERT INTO guest_orders (reference, order_id, guest_name, guest_phone, note, created_at) VALUES ('EO-222222','o1','Ayanda','0825550101','Table 4','t')").run();

    run(db, files.find((f) => f.startsWith("0015"))!);
    expect(db.prepare("SELECT * FROM guest_orders").all()).toEqual([{
      reference: "EO-222222", order_id: "o1", guest_name: "Ayanda", guest_phone: "0825550101", note: "Table 4", created_at: "t",
      status_token_hash: null, decided_at: null, decline_reason: null,
    }]);
    expect(() => db.prepare("UPDATE guest_orders SET decline_reason = ?").run("x".repeat(201))).toThrow(/CHECK/);
  });
});
