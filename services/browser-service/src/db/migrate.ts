import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";

const MIGRATION_FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export interface MigrationFile {
  id: string;
  name: string;
  sql: string;
  checksum: string;
}

/**
 * Locates the migrations directory. Works both from `src/` (tsx) and from
 * `dist/` (compiled output) without any environment variable.
 */
export function resolveMigrationsDir(startDir?: string): string {
  const here = startDir ?? path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, "migrations"), path.join(here, "..", "migrations"), path.join(here, "..", "..", "migrations")];
  for (const candidate of candidates) {
    if (existsSync(candidate) && readdirSafe(candidate).length > 0) return candidate;
  }
  throw new Error(`Could not locate a migrations directory from ${here}`);
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir).filter((entry) => MIGRATION_FILE.test(entry));
  } catch {
    return [];
  }
}

export async function loadMigrations(dir: string): Promise<MigrationFile[]> {
  const entries = await readdir(dir);
  const files = entries.filter((entry) => MIGRATION_FILE.test(entry)).sort();
  const migrations: MigrationFile[] = [];
  for (const file of files) {
    const match = MIGRATION_FILE.exec(file);
    if (!match) continue;
    const sql = await readFile(path.join(dir, file), "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");
    migrations.push({ id: file.replace(/\.sql$/, ""), name: match[2] ?? "", sql, checksum });
  }
  return migrations;
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

const MIGRATIONS_TABLE_SQL = `
create table if not exists schema_migrations (
  id          text primary key,
  applied_at  timestamptz not null default now(),
  checksum    text not null
);
`;

/**
 * Applies every pending migration in id order inside one transaction per file.
 * An already-applied file whose checksum changed is treated as an error: the
 * schema history must never silently diverge between environments.
 */
export async function runMigrations(pool: pg.Pool, dir?: string): Promise<MigrationResult> {
  const migrationsDir = dir ?? resolveMigrationsDir();
  const migrations = await loadMigrations(migrationsDir);
  const client = await pool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];

  try {
    await client.query("select pg_advisory_lock($1)", [42424242]);
    await client.query(MIGRATIONS_TABLE_SQL);

    const existing = await client.query<{ id: string; checksum: string }>("select id, checksum from schema_migrations");
    const appliedById = new Map(existing.rows.map((row) => [row.id, row.checksum]));

    for (const migration of migrations) {
      const previousChecksum = appliedById.get(migration.id);
      if (previousChecksum !== undefined) {
        if (previousChecksum !== migration.checksum) {
          throw new Error(
            `Migration ${migration.id} was modified after it was applied (checksum mismatch). ` +
              "Create a new migration instead of editing an applied one.",
          );
        }
        skipped.push(migration.id);
        continue;
      }

      try {
        await client.query("BEGIN");
        await client.query(migration.sql);
        await client.query("insert into schema_migrations (id, checksum) values ($1, $2)", [migration.id, migration.checksum]);
        await client.query("COMMIT");
        applied.push(migration.id);
      } catch (error) {
        await client.query("ROLLBACK");
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Migration ${migration.id} failed: ${message}`);
      }
    }
  } finally {
    try {
      await client.query("select pg_advisory_unlock($1)", [42424242]);
    } catch {
      /* connection may already be gone */
    }
    client.release();
  }

  return { applied, skipped };
}
