/**
 * Stands in for @supabase/supabase-js in the analyst tests only (vitest.config.ts aliases it).
 * The website's receiver calls `createClient(...).rpc(name, args)`; here that goes straight to the same database function
 * that PostgREST would call, with the same named arguments, so the route, the signature check and the persistence are the real ones.
 */
import pg from "pg";

export const hold: { pool: pg.Pool | null } = ((globalThis as { __analystPool?: { pool: pg.Pool | null } }).__analystPool ??= { pool: null });
const ALLOWED = new Set(["supplier_event", "supplier_products"]);

export function createClient() {
  return {
    async rpc(fn: string, args: Record<string, unknown>) {
      if (!ALLOWED.has(fn) || !hold.pool) return { data: null, error: { code: "PGRST202", message: `no such function ${fn}` } };
      const names = Object.keys(args);
      try {
        const r = await hold.pool.query(`select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(", ")}) as data`, names.map((n) => args[n]));
        return { data: r.rows[0].data, error: null };
      } catch (e) { return { data: null, error: { code: (e as { code?: string }).code ?? "XX000", message: (e as Error).message } }; }
    },
  };
}
