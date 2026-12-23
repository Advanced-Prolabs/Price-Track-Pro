import { afterAll, beforeAll, expect, it } from "vitest";
import { db, makeUser } from "./helpers";

/** Customer capture was removed. What it recorded before stays private, is never checked, and still goes on its stated date. */
type User = Awaited<ReturnType<typeof makeUser>>;
let owner: User, other: User, listing = "", product = "";
const one = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows[0];
const capture = async (days: number) => (await one(`insert into captures (user_id, listing_id, retailer_id, kind, url, status, page, created_at) select $1, id, retailer_id, 'register', url, 'recorded', '{"html":"<p>x</p>"}', now() - make_interval(days => $3) from product_listings where id = $2 returning id`, owner.id, listing, days)).id as string;

beforeAll(async () => {
  [owner, other] = [await makeUser({ plan: "pro" }), await makeUser({ plan: "pro" })]; const url = `https://www.jbhifi.com.au/products/captured-${Date.now()}`;
  listing = (await one(`insert into product_listings (retailer_id, url, variant_key, owner_id, title, current_cents, currency, last_status, last_confirmed_at, last_checked_at, next_check_at) select id, $1, '~' || $2::uuid || '~', $2, 'Captured machine', 119800, 'AUD', 'confirmed', now(), now(), now() from retailers where name = 'JB Hi-Fi' returning id`, url, owner.id)).id;
  product = (await one(`insert into monitored_products (user_id, name, interval_minutes) values ($1, 'Captured machine', 360) returning id`, owner.id)).id; await db.query(`insert into monitored_listings (monitored_product_id, listing_id) values ($1, $2)`, [product, listing]);
  await db.query(`insert into price_observations (listing_id, retailer_id, observed_at, status, amount_cents, currency, stock, confidence, method, source_url, channel) select id, retailer_id, now(), 'confirmed', 119800, 'AUD', 'in_stock', 75, 'browser', url, 'assisted' from product_listings where id = $1`, [listing]);
});
afterAll(async () => { await db.end(); });

it("nothing can be captured any more, and an older tracker finds nothing to read", async () => {
  for (const [fn, args] of [["capture_info", { p_url: "https://www.jbhifi.com.au/x" }], ["capture_submit", { p_url: "https://www.jbhifi.com.au/x", p_variant: "", p_page: { html: "" }, p_extension: "1" }], ["assisted_start", { p_url: "https://www.jbhifi.com.au/x" }], ["admin_captures", {}]] as const) expect((await owner.client.rpc(fn, args)).error?.code, fn).toBe("PGRST202");
  const waiting = await capture(0); await db.query(`update captures set status = 'received' where id = $1`, [waiting]); expect((await db.query(`select * from private.claim_capture()`)).rows).toHaveLength(0); await db.query(`delete from captures where id = $1`, [waiting]);
});
it("a price that was captured says that it can't be tracked, and is never checked", async () => {
  const { data } = await owner.client.from("product_listings").select("current_cents,next_check_at,monitoring_state").eq("id", listing).single(); expect(data).toEqual({ current_cents: 119800, next_check_at: null, monitoring_state: "unavailable" });
  await db.query(`select private.enqueue_due_checks(500)`); expect((await db.query(`select 1 from monitoring_jobs where listing_id = $1`, [listing])).rows).toHaveLength(0);
});
it("it stays with its customer, who finds it in their data download", async () => {
  expect((await other.client.from("product_listings").select("id").eq("id", listing)).data).toEqual([]); expect((await other.client.from("captures").select("id")).data).toEqual([]);
  expect(JSON.stringify((await owner.client.rpc("export_my_data")).data)).toContain("119800");
});
it("page copies go after 7 days, records after a year, and all of it with the account", async () => {
  const [fresh, week, year] = [await capture(1), await capture(8), await capture(366)]; await db.query(`select private.browser_maintenance()`);
  const left = async (id: string) => (await one(`select page is not null as page from captures where id = $1`, id)) ?? null; expect([await left(fresh), await left(week), await left(year)]).toEqual([{ page: true }, { page: false }, null]);
  await db.query(`delete from auth.users where id = $1`, [owner.id]); for (const t of ["product_listings where id", "price_observations where listing_id", "captures where listing_id"]) expect((await db.query(`select 1 from ${t} = $1`, [listing])).rows, t).toHaveLength(0);
});
