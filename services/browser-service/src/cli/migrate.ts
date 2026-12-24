import { loadConfig } from "../config.js";
import { createLogger } from "../logger.js";
import { createPool, poolOptionsFromConfig } from "../db/pool.js";
import { resolveMigrationsDir, runMigrations } from "../db/migrate.js";

/**
 * `npm run migrate` — applies pending migrations and exits.
 *
 * In Docker this is what the one-shot `migrate` service runs before the API
 * container starts. It is idempotent: already-applied migrations are skipped
 * and their checksum verified.
 */
async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger(config.logLevel, { role: "migrate" });
  const pool = createPool(poolOptionsFromConfig(config));
  try {
    const result = await runMigrations(pool, resolveMigrationsDir());
    logger.info({ applied: result.applied, skipped: result.skipped }, "migrations complete");
    process.stdout.write(JSON.stringify({ applied: result.applied, skipped: result.skipped }) + "\n");
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    JSON.stringify({ level: "fatal", msg: "migration failed", error: error instanceof Error ? error.message : String(error) }) + "\n",
  );
  process.exit(1);
});
