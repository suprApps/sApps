/**
 * Hub Tenancy: runs the SQL migrations in ./drizzle.
 *
 * Call `runMigrations(db)` once at Hub startup. Drizzle records what has been applied, so it
 * is safe to call on every start: only new migrations run.
 */

import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { HubDb } from "./client.js";

export function runMigrations(db: HubDb): void {
  // Two levels up from src/db (or dist/db) is the package root, where ./drizzle lives.
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
}
