import { z } from "zod";
import { ConfigError } from "./config-error.js";
import type { DatabaseOptions } from "./db/pool.js";

/**
 * Database-only configuration.
 *
 * Migrations and seeding touch PostgreSQL and nothing else, so they must not
 * require API keys, webhook secrets or browser settings. Keeping this schema
 * separate means a fresh checkout can run `npm run migrate` with `DATABASE_URL`
 * alone, and the `migrate` container in Docker Compose needs no API secrets.
 *
 * The API server keeps its own strict schema in `src/config.ts`; nothing here
 * weakens that.
 */

const SCHEMES = new Set(["postgres:", "postgresql:"]);

const bool = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((value) => {
      if (value === undefined || value === "") return fallback;
      return ["1", "true", "yes", "on"].includes(value.toLowerCase());
    });

const int = (fallback: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value.trim() === "") return fallback;
      if (!/^-?\d+$/.test(value.trim())) {
        ctx.addIssue({ code: "custom", message: `expected an integer, received "${value}"` });
        return z.NEVER;
      }
      const parsed = Number.parseInt(value, 10);
      if (parsed < min || parsed > max) {
        ctx.addIssue({ code: "custom", message: `expected ${min}..${max}, received ${parsed}` });
        return z.NEVER;
      }
      return parsed;
    });

const DatabaseSchema = z.object({
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  // Validated by parseDatabaseUrl() so a missing value reports the actionable
  // "DATABASE_URL is required" instead of zod's generic type message.
  DATABASE_URL: z.string().optional(),
  DATABASE_POOL_MAX: int(2, 1, 200),
  DATABASE_SSL: bool(false),
});

export interface DatabaseConfig {
  logLevel: string;
  database: DatabaseOptions;
}

/**
 * Validates that the connection string is a well-formed PostgreSQL URL.
 *
 * `new URL` accepts almost anything, so the scheme is checked explicitly and
 * the hostname is required: a bare `postgres:///db` would silently connect to
 * a default socket and hide a typo in the deployment configuration.
 */
export function parseDatabaseUrl(raw: string | undefined): string {
  if (raw === undefined || raw.trim().length === 0) throw new ConfigError("DATABASE_URL is required");
  const trimmed = raw.trim();

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ConfigError(
      "DATABASE_URL is not a valid URL. Expected postgres://user:password@host:port/database",
    );
  }

  if (!SCHEMES.has(url.protocol)) {
    throw new ConfigError(
      `DATABASE_URL must use the postgres:// or postgresql:// scheme, received "${url.protocol.replace(":", "")}"`,
    );
  }
  if (url.hostname.length === 0) {
    throw new ConfigError(`DATABASE_URL must include a host, received "${trimmed}"`);
  }
  const database = url.pathname.replace(/^\//, "");
  if (database.length === 0) {
    throw new ConfigError("DATABASE_URL must include a database name");
  }
  return trimmed;
}

/** Loads configuration for database-only commands (migrate, seed). */
export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  const parsed = DatabaseSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`Invalid database configuration: ${issues}`);
  }
  const v = parsed.data;

  return {
    logLevel: v.LOG_LEVEL,
    database: {
      url: parseDatabaseUrl(v.DATABASE_URL),
      poolMax: v.DATABASE_POOL_MAX,
      ssl: v.DATABASE_SSL,
    },
  };
}
