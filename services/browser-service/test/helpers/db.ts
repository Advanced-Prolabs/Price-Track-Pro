import pg from "pg";
import { createPool, poolOptionsFromConfig } from "../../src/db/pool.js";
import { resolveMigrationsDir, runMigrations } from "../../src/db/migrate.js";
import { testConfig } from "./preferences.js";

/**
 * Database fixtures for tests.
 *
 * Tests run against a real PostgreSQL instance. Each test file gets its own
 * pool; tables are truncated between tests so one test cannot observe another's
 * rows. Migrations are applied once per process.
 */

let migrated = false;

export async function createTestPool(): Promise<pg.Pool> {
  const config = testConfig();
  const pool = createPool(poolOptionsFromConfig(config));
  if (!migrated) {
    await runMigrations(pool, resolveMigrationsDir());
    migrated = true;
  }
  return pool;
}

/** Removes all service rows. Order matters because of foreign keys. */
export async function truncateAll(pool: pg.Pool): Promise<void> {
  await pool.query(`
    truncate table
      webhook_deliveries,
      outbound_events,
      price_observations,
      monitor_executions,
      monitor_jobs,
      browser_sessions,
      extraction_rules,
      retailer_profiles,
      service_audit_logs,
      service_instances
    restart identity cascade
  `);
}

export async function closePool(pool: pg.Pool): Promise<void> {
  await pool.end();
}

/** Counts rows in a table, for assertions that do not care about the payload. */
export async function countRows(pool: pg.Pool, table: string): Promise<number> {
  // Table name comes from a fixed allowlist in tests, never from user input.
  const allowed = new Set([
    "monitor_jobs",
    "monitor_executions",
    "price_observations",
    "outbound_events",
    "webhook_deliveries",
    "service_audit_logs",
    "retailer_profiles",
    "extraction_rules",
  ]);
  if (!allowed.has(table)) throw new Error(`countRows: unexpected table ${table}`);
  const result = await pool.query(`select count(*)::text as count from ${table}`);
  return Number(result.rows[0]?.count ?? 0);
}

/** Polls until a predicate is true, or throws after the timeout. */
export async function waitFor<T>(
  description: string,
  fn: () => Promise<T | null | undefined | false>,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 150;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  for (;;) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for: ${description}${lastError ? ` (last error: ${String(lastError)})` : ""}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
