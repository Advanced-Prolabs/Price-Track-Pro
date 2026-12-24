import pg from "pg";
import type { AppConfig } from "../config.js";

export interface DatabaseOptions {
  url: string;
  poolMax: number;
  ssl: boolean;
}

export function createPool(options: DatabaseOptions): pg.Pool {
  const pool = new pg.Pool({
    connectionString: options.url,
    max: options.poolMax,
    ssl: options.ssl ? { rejectUnauthorized: true } : undefined,
    // The service stores UTC everywhere; pin the session timezone so that
    // timestamp interpretation is identical in every container.
    options: "-c timezone=UTC",
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    application_name: "price-track-browser-service",
  });
  pool.on("error", (error: Error) => {
    // Pool-level errors (for example a terminated backend) must not crash the
    // process; the next query retries with a fresh connection.
    console.error(JSON.stringify({ level: "error", msg: "database pool error", error: error.message }));
  });
  return pool;
}

export function poolOptionsFromConfig(config: AppConfig): DatabaseOptions {
  return { url: config.database.url, poolMax: config.database.poolMax, ssl: config.database.ssl };
}

/** Runs a callback inside a transaction, rolling back on any thrown error. */
export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* the transaction is already unusable; rethrow the original error */
    }
    throw error;
  } finally {
    client.release();
  }
}


/** Minimal query surface shared by pg.Pool and pg.PoolClient. */
export interface Queryable {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<R>>;
}
