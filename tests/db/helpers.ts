import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";

function status() {
  if (process.env.TEST_SUPABASE_URL) return { API_URL: process.env.TEST_SUPABASE_URL, PUBLISHABLE_KEY: process.env.TEST_SUPABASE_KEY!, SECRET_KEY: process.env.TEST_SUPABASE_SECRET!, DB_URL: process.env.TEST_DATABASE_URL! };
  const out = execFileSync("npx", ["supabase", "status", "-o", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return JSON.parse(out.slice(out.indexOf("{"))) as { API_URL: string; PUBLISHABLE_KEY: string; SECRET_KEY: string; DB_URL: string };
}
export const env = status();
if (!/127\.0\.0\.1|localhost/.test(env.DB_URL)) throw new Error("Database tests only run against a local stack.");
export const db = new pg.Pool({ connectionString: env.DB_URL, max: 5 });
export const admin = createClient(env.API_URL, env.SECRET_KEY, { auth: { persistSession: false } });
export const anon = () => createClient(env.API_URL, env.PUBLISHABLE_KEY, { auth: { persistSession: false } });

// These stores refused real visits, so they are held back. Nothing in these tests visits them, and most tests need an open store.
await db.query(`update retailer_access_policies set access = 'unreviewed' where retailer_id in (select id from retailers where name in ('The Good Guys', 'Harvey Norman', 'Bing Lee')) and access = 'restricted'`);

let n = 0;
export async function makeUser(opts: { trial?: boolean; plan?: string; confirmed?: boolean; email?: string } = {}): Promise<{ id: string; email: string; client: SupabaseClient }> {
  const email = opts.email ?? `t${Date.now()}x${process.pid}x${n++}@example.test`;
  const legal = (await anon().rpc("current_legal_versions")).data as Record<string, string>;
  const { data, error } = await admin.auth.admin.createUser({ email, password: "correct-horse-9", email_confirm: opts.confirmed ?? true, user_metadata: { terms_version: legal.terms, privacy_version: legal.privacy } });
  if (error) throw error;
  const client = anon();
  if (opts.confirmed !== false) { const r = await client.auth.signInWithPassword({ email, password: "correct-horse-9" }); if (r.error) throw r.error; }
  if (opts.trial) { const r = await client.rpc("activate_trial"); if (r.error) throw r.error; }
  if (opts.plan) await db.query(`insert into subscriptions (user_id, plan_id, status, source, current_period_start, current_period_end) select $1, id, 'active', 'admin_grant', now(), now() + interval '30 days' from subscription_plans where code = $2`, [data.user!.id, opts.plan]);
  return { id: data.user!.id, email, client };
}

export async function makeListing(o: { name?: string; cents?: number | null; retailer?: string; productId?: string | null; url?: string } = {}) {
  const r = await db.query(`select id from retailers where name = $1`, [o.retailer ?? "The Good Guys"]);
  const productId = o.productId ?? (await db.query(`insert into products (name) values ($1) returning id`, [o.name ?? "Test product"])).rows[0].id;
  const l = await db.query(`insert into product_listings (retailer_id, product_id, url, title, match_status, current_cents, currency, last_confirmed_at, next_check_at, stock)
    values ($1, $2, $3, $4, 'matched', $5, 'AUD', case when $5::int is null then null else now() end, now(), 'in_stock') returning id`,
    [r.rows[0].id, productId, o.url ?? `https://www.thegoodguys.example/${Date.now()}-${n++}`, o.name ?? "Test product", o.cents === undefined ? 100000 : o.cents]);
  return { listingId: l.rows[0].id as string, productId: productId as string, retailerId: r.rows[0].id as string };
}

export async function watch(userId: string, listingIds: string[], productId: string | null = null, interval = 1440): Promise<string> {
  const m = await db.query(`insert into monitored_products (user_id, product_id, name, interval_minutes) values ($1, $2, 'Mine', $3) returning id`, [userId, productId, interval]);
  for (const l of listingIds) await db.query(`insert into monitored_listings (monitored_product_id, listing_id, start_cents) select $1, id, current_cents from product_listings where id = $2`, [m.rows[0].id, l]);
  return m.rows[0].id;
}

/** The code an authenticator app would show. */
export function totp(secret: string, at = Date.now()) {
  const bits = [...secret.replace(/=+$/, "").toUpperCase()].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2))), t = Buffer.alloc(8); t.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac("sha1", key).update(t).digest(), o = h[19]! & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** An administrator who has finished two-step sign-in. */
export async function makeAdmin(role: string) {
  const u = await makeUser();
  await db.query(`insert into user_roles (user_id, role_code) values ($1, $2)`, [u.id, role]);
  const { data, error } = await u.client.auth.mfa.enroll({ factorType: "totp" }); if (error) throw error;
  const r = await u.client.auth.mfa.challengeAndVerify({ factorId: data.id, code: totp(data.totp.secret) }); if (r.error) throw r.error;
  return { ...u, secret: data.totp.secret };
}
