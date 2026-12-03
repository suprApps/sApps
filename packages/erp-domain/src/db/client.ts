// ERP Domain — drizzle-orm SQLite client factory
// TASK-ERP-001

import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

export type ErpDb = ReturnType<typeof createErpDb>;

/** Create (or open) the Hub's private ERP SQLite database.
 *  @param dbPath  Absolute path to the .db file. Use ":memory:" for tests. */
export function createErpDb(dbPath: string) {
  const sqlite = new Database(dbPath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  return drizzle(sqlite, { schema });
}
