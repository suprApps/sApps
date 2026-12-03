// Hub Tenancy — drizzle-orm SQLite client factory
// Returns a drizzle db instance backed by a local SQLite file.
// TASK-TEN-001

import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

export type HubDb = ReturnType<typeof createHubDb>;

/** Create (or open) the Hub's private SQLite database.
 *  @param dbPath  Absolute path to the .db file. Use ":memory:" for tests. */
export function createHubDb(dbPath: string) {
  const sqlite = new Database(dbPath);
  try {
    // WAL mode: better concurrent read performance; safe for single-process Hub.
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
  } catch (error) {
    sqlite.close(); // e.g. the file is not a database: do not leave it open
    throw error;
  }
  return drizzle(sqlite, { schema });
}
