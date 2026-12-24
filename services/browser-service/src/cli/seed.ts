import { loadDatabaseConfig } from "../database-config.js";
import { ConfigError } from "../config-error.js";
import { createLogger } from "../logger.js";
import { createPool } from "../db/pool.js";
import { resolveMigrationsDir, runMigrations } from "../db/migrate.js";
import { ProfileRepository } from "../db/repositories/profiles.js";
import { allAdapters } from "../retailers/adapters/index.js";
import { newId } from "../domain/ids.js";

/**
 * `npm run seed` — writes the built-in retailer adapters into the database as
 * retailer_profiles + extraction_rules rows.
 *
 * The engine does not strictly need these rows (it falls back to the compiled-in
 * adapters), but seeding them makes the retailer configuration editable at
 * runtime: an operator can update a selector in extraction_rules after a
 * retailer changes its markup, without rebuilding the image. Every write is an
 * idempotent upsert, so running this repeatedly is safe.
 *
 * Seeding only needs database access, so it uses the database-only
 * configuration loader: no API keys or webhook secrets are required.
 */
async function main(): Promise<void> {
  const config = loadDatabaseConfig(process.env);
  const logger = createLogger(config.logLevel, { role: "seed" });
  const pool = createPool(config.database);

  try {
    // Seeding presumes the schema exists; applying migrations here means the
    // command works on a fresh database too.
    await runMigrations(pool, resolveMigrationsDir());

    const profiles = new ProfileRepository(pool);
    let profilesWritten = 0;
    let rulesWritten = 0;

    for (const adapter of allAdapters()) {
      const currency = adapter.currency ?? "AUD";
      for (const domain of adapter.domains) {
        await profiles.upsert({
          id: newId("ret"),
          domain,
          retailerName: adapter.name,
          adapterKey: adapter.key,
          defaultCurrency: currency,
          settings: {
            currencySelectors: adapter.currencySelectors ?? [],
            notes: adapter.notes ?? [],
            seed: "built_in_adapters",
          },
        });
        profilesWritten += 1;

        await profiles.upsertRule({
          id: newId("rule"),
          domain,
          ruleName: `${adapter.key}_default`,
          priority: 100,
          priceSelectors: adapter.priceSelectors,
          availabilitySelectors: adapter.availabilitySelectors,
          excludeSelectors: adapter.excludeSelectors,
          currencyHint: currency,
          priceJsonPaths: [],
        });
        rulesWritten += 1;
      }
    }

    const summary = { adapters: allAdapters().length, profilesUpserted: profilesWritten, rulesUpserted: rulesWritten };
    logger.info(summary, "retailer adapters seeded");
    process.stdout.write(JSON.stringify(summary) + "\n");
  } finally {
    await pool.end().catch(() => {
      /* the pool may already be closed after a fatal connection error */
    });
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  const prefix = error instanceof ConfigError ? "configuration error: " : "";
  process.stderr.write(JSON.stringify({ level: "fatal", msg: "seed failed", error: `${prefix}${message}` }) + "\n");
  process.exit(1);
});
