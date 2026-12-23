import pg from "pg";
import { databaseSsl } from "../../apps/worker/src/ssl";

/** Null when the tracker can work with this database, otherwise what to tell the person. */
export async function check(url: string): Promise<string | null> {
  const c = new pg.Client({ connectionString: url, ssl: databaseSsl(url, process.env), connectionTimeoutMillis: 15_000 });
  try {
    await c.connect();
    return (await c.query(`select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'price_observations' and column_name = 'price_type') as ok`)).rows[0].ok ? null : "Connected, but the ninth database file hasn't been run yet. Run it in the Supabase SQL Editor, then start this again.";
  } catch (e) {
    const { code, message } = e as { code?: string; message: string };
    if (code === "28P01" || /password authentication/i.test(message)) return "Supabase didn't accept that password. A new password can take a minute to start working.";
    if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|timeout/i.test(`${code} ${message}`)) return "Couldn't reach the database. Check the internet connection and try again.";
    return `The database didn't accept the connection: ${message.slice(0, 160)}`;
  } finally { await c.end().catch(() => {}); }
}
