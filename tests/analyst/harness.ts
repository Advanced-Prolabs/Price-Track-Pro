import pg from "pg";
import { inject } from "vitest";
import { hold } from "./supabase-pg";

/** The analyst tests' own database: every migration, on a server that needs no Docker. See global.ts. */
export const db = new pg.Pool({ connectionString: inject("analystDatabase"), max: 12 });
hold.pool = db;
let n = 0;
export const one = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows[0];

/** A store that may be visited, with one page that a paying customer follows, and a supplier connection that covers it. */
export async function store(o: { url?: string; access?: string; connect?: boolean } = {}) {
  const i = `${Date.now()}x${n++}`, domain = `an${i}.test`;
  const r = await one(`insert into retailers (name, homepage) values ($1, $2) returning id`, domain, `https://${domain}`);
  await db.query(`insert into retailer_domains values ($1, $2)`, [domain, r.id]);
  await db.query(`insert into retailer_access_policies (retailer_id, access) values ($1, $2) on conflict (retailer_id) do update set access = excluded.access`, [r.id, o.access ?? "allowed"]);
  await db.query(`insert into retailer_adapters (retailer_id) values ($1) on conflict do nothing`, [r.id]);
  const url = o.url ?? `https://www.${domain}/products/lamp`;
  const l = await one(`insert into product_listings (retailer_id, url, title, currency, next_check_at) values ($1, $2, 'Acme Lamp', 'AUD', now() - interval '1 minute') returning id`, r.id, url);
  const email = `u${i}@example.test`, u = await one(`insert into auth.users (email, raw_user_meta_data) values ($1, '{}') returning id`, email);
  await db.query(`insert into subscriptions (user_id, plan_id, status, source, current_period_start, current_period_end) select $1, id, 'active', 'admin_grant', now(), now() + interval '30 days' from subscription_plans where code = 'pro'`, [u.id]);
  const m = await one(`insert into monitored_products (user_id, name, interval_minutes) values ($1, 'Mine', 5) returning id`, u.id);
  await db.query(`insert into monitored_listings (monitored_product_id, listing_id) values ($1, $2)`, [m.id, l.id]);
  let supplier: { id: string; key: string } | null = null;
  if (o.connect !== false) {
    // The same thing admin_add_supplier does, written directly because there is no signed-in administrator here.
    const key = (await one(`select encode(extensions.gen_random_bytes(32), 'hex') as k`)).k as string;
    const s = await one(`insert into price_suppliers (name, basis, live) values ('The analyst', 'Agreement of 24 December', true) returning id`);
    await db.query(`insert into private.price_supplier_keys (supplier_id, secret) values ($1, $2)`, [s.id, key]);
    await db.query(`insert into data_sources (kind, name, retailer_id, url, format, currency, basis, enabled, supplier_id) values ('feed', 'The analyst', $1, $2, 'json', 'AUD', 'Agreement of 24 December', true, $3)`, [r.id, `https://supplier.invalid/${s.id}`, s.id]);
    supplier = { id: s.id, key };
  }
  return { retailer: r.id as string, listing: l.id as string, url, domain, user: u.id as string, supplier };
}

export const request = async (listing: string, reason = "scheduled") => (await one(`select * from public.request_price($1, $2)`, listing, reason)) as { id: string; status: string; supplier_id: string | null };
export const row = async (id: string) => one(`select * from price_requests where id = $1`, id);
export const claim = async (worker: string, lease = 120, limit = 10) => (await db.query(`select * from private.claim_price_requests($1, $2, $3)`, [worker, lease, limit])).rows as Array<{ id: string; status: string; attempts: number; lease_owner: string; execution_id: string | null }>;
