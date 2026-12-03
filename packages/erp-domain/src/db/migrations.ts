/**
 * ERP Domain — drizzle migrations runner.
 *
 * Call `runMigrations(db)` once at Hub startup or test setup to apply
 * all pending SQL migrations from the ./drizzle folder.
 *
 * TASK-ERP-001
 */

import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import type { ErpDb } from './client.js';

/**
 * Apply all pending migrations to the given ERP database.
 * Idempotent — safe to call multiple times; drizzle tracks applied migrations.
 *
 * @param db  The drizzle database instance (from createErpDb)
 */
export function runMigrations(db: ErpDb): void {
  // The migrate function expects a filesystem path to the migrations folder.
  // Resolve relative to this module: ../../drizzle (two levels up from src/db/migrations.ts)
  const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));
  migrate(db, { migrationsFolder });
}
