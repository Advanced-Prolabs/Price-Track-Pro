import { loadConfig } from "../config.js";
import { createLogger } from "../logger.js";
import { createPool, poolOptionsFromConfig } from "../db/pool.js";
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
 */
async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger(config.logLevel, { role: "seed" });
  const pool = createPool(poolOptionsFromConfig(config));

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
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    JSON.stringify({ level: "fatal", msg: "seed failed", error: error instanceof Error ? error.message : String(error) }) + "\n",
  );
  process.exit(1);
});
