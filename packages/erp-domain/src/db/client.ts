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
  try {
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
  } catch (error) {
    sqlite.close(); // e.g. the file is not a database: do not leave it open
    throw error;
  }
  return drizzle(sqlite, { schema });
}
