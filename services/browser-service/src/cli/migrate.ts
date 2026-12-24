import { loadDatabaseConfig } from "../database-config.js";
import { ConfigError } from "../config-error.js";
import { createLogger } from "../logger.js";
import { createPool } from "../db/pool.js";
import { resolveMigrationsDir, runMigrations } from "../db/migrate.js";

/**
 * `npm run migrate` — applies pending migrations and exits.
 *
 * In Docker this is what the one-shot `migrate` service runs before the API
 * container starts. It is idempotent: already-applied migrations are skipped
 * and their checksum verified.
 *
 * Only database configuration is required (`DATABASE_URL`, plus optional
 * `DATABASE_POOL_MAX`, `DATABASE_SSL`, `LOG_LEVEL`). API keys and webhook
 * secrets belong to the API server and are deliberately not read here.
 */
async function main(): Promise<void> {
  const config = loadDatabaseConfig(process.env);
  const logger = createLogger(config.logLevel, { role: "migrate" });
  const pool = createPool(config.database);
  let exitCode = 0;
  try {
    const result = await runMigrations(pool, resolveMigrationsDir());
    logger.info({ applied: result.applied, skipped: result.skipped }, "migrations complete");
    process.stdout.write(JSON.stringify({ applied: result.applied, skipped: result.skipped }) + "\n");
  } catch (error) {
    exitCode = 1;
    logger.error({ error: error instanceof Error ? error.message : String(error) }, "migration failed");
    throw error;
  } finally {
    // Always close the pool so the process exits instead of hanging on an
    // open connection, regardless of whether the run succeeded.
    await pool.end().catch(() => {
      /* the pool may already be closed after a fatal connection error */
    });
    if (exitCode !== 0) process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  const prefix = error instanceof ConfigError ? "configuration error: " : "";
  process.stderr.write(JSON.stringify({ level: "fatal", msg: "migration failed", error: `${prefix}${message}` }) + "\n");
  process.exit(1);
});
