import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { emptyIdentity, emptyResult } from "@ptp/engine";
import { db, makeUser, watch } from "../../../tests/db/helpers";
import { lookElsewhere } from "../src/elsewhere";
import { runJob, type Extractor, type Job } from "../src/jobs";
import type { Downloader } from "../src/sources";
import { Turn } from "../src/turn";

type U = Awaited<ReturnType<typeof makeUser>>;
let u: U, n = 0; const opened: string[] = [], read: string[] = [];
beforeAll(async () => { u = await makeUser({ plan: "pro" }); });
beforeEach(async () => { opened.length = 0; read.length = 0; for (const t of ["monitoring_jobs", "store_pages", "store_catalogues", "same_model_pages"]) await db.query(`delete from ${t}`); 
  // Pages and stores left by other tests must not fill the rounds of 20.
  await db.query(`update product_listings set elsewhere = '{"at": "2999-01-01"}'`);
  await db.query(`insert into store_catalogues (retailer_id, next_at) select id, now() + interval '7 days' from retailers`); await db.query(`update monitored_products set status = 'paused' where user_id = $1`, [u.id]); });
afterAll(() => db.end());
const one = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows[0];
async function store(access = "unreviewed") {
  const domain = `els${Date.now()}x${n++}.com.au`, id = (await one(`insert into retailers (name, homepage) values ($1, $2) returning id`, domain, `https://${domain}`)).id as string;
  await db.query(`insert into retailer_domains values ($1, $2)`, [domain, id]); await db.query(`insert into retailer_access_policies (retailer_id, access, min_delay_seconds) values ($1, $2, 1)`, [id, access]); await db.query(`insert into retailer_adapters (retailer_id, adapter_id) values ($1, 'test')`, [id]); return { id, domain };
}
/** A made-up model for each test, so tests don't find each other's pages. */
async function closed(slug?: string, user = u) { const s = await store("restricted"), model = `QX${Date.now() % 1e6}${n}T`, url = `https://${s.domain}/products/${slug ?? `acme-coffee-machine-${model.toLowerCase()}`}`, listing = (await one(`insert into product_listings (retailer_id, url, last_status, last_reason) values ($1, $2, 'blocked', 'policy_restricted') returning id`, s.id, url)).id as string; return { ...s, model, url, listing, monitored: await watch(user.id, [listing], null, 60) }; }
type C = Awaited<ReturnType<typeof closed>>;
const look = async () => { const c = await db.connect(); try { return await lookElsewhere(c); } finally { c.release(); } };
const lists = (s: { domain: string }, urls: string[]): Downloader => async (q) => { read.push(q.url); expect(q.store).toBe(true); const h = new URL(q.url).hostname; if (h !== s.domain) return { status: 404, body: "" }; return q.url.endsWith("robots.txt") ? { status: 200, body: `Sitemap: https://${s.domain}/index.xml` } : q.url.endsWith("index.xml") ? { status: 200, body: `<sitemapindex><loc>https://${s.domain}/products.xml</loc><loc>https://${s.domain}/blog.xml</loc><loc>https://elsewhere.example/products.xml</loc></sitemapindex>` } : { status: 200, body: `<urlset>${urls.map((x) => `<loc>https://${s.domain}${x}</loc>`).join("")}</urlset>` }; };
const sells = (name: (url: string) => string, cents = 45000): Extractor => async (q) => { opened.push(q.url); return { result: emptyResult(q.url, "confirmed", null, { amountCents: cents, currency: "AUD", stock: "in_stock", product: { ...emptyIdentity(), name: name(q.url), brand: "Acme" }, confidence: { score: 90, signals: [], agreement: 15, penalties: [] } }), httpStatus: 200, retryAfterSeconds: null }; };
const run = async (kind: string, ex: Extractor, d?: Downloader, retailer?: string) => { for (;;) { const j = (await db.query(`update monitoring_jobs set status = 'running', attempts = 3 where id = (select id from monitoring_jobs where kind = $1 and status = 'queued' and ($2::uuid is null or retailer_id = $2) limit 1) returning *`, [kind, retailer ?? null])).rows[0] as Job | undefined; if (!j) return; await runJob(db, j, ex, undefined, undefined, d); } };
const never: Extractor = async () => { throw new Error("a page was opened"); };
const followed = async (c: C) => (await db.query(`select l.retailer_id, l.current_cents, ml.auto from monitored_listings ml join product_listings l on l.id = ml.listing_id where ml.monitored_product_id = $1 and l.id <> $2`, [c.monitored, c.listing])).rows;
const state = async (c: C) => (await one(`select elsewhere ->> 'state' as s from product_listings where id = $1`, c.listing)).s;

describe("the same model elsewhere", () => {
  it("is found in an open store's own list, opened once, and followed as that store's price", async () => {
    const c = await closed(), s = await store(), m = c.model.toLowerCase(); await look(); expect(await state(c)).toBe("LOOKING");
    await run("catalogue", never, lists(s, [`/p/acme-machine-${m}`, `/p/acme-machine-${m}x`, "/p/about-us", "/p/other-ab12345"]), s.id); expect(read).toEqual([`https://${s.domain}/robots.txt`, `https://${s.domain}/index.xml`, `https://${s.domain}/products.xml`]); expect(await one(`select pages, error from store_catalogues where retailer_id = $1`, s.id)).toEqual({ pages: 3, error: null });
    await look(); await run("same_model", sells(() => "Acme Coffee Machine")); expect(opened).toEqual([`https://${s.domain}/p/acme-machine-${m}`]);
    expect(await followed(c)).toEqual([{ retailer_id: s.id, current_cents: 45000, auto: true }]); expect(await one(`select current_cents, last_status from product_listings where id = $1`, c.listing)).toEqual({ current_cents: null, last_status: "blocked" }); await look(); expect(await state(c)).toBe("FOUND");
    // Nothing is opened again, and the store's list waits a week.
    await look(); expect((await one(`select count(*)::int as n from monitoring_jobs where status = 'queued' and (kind = 'same_model' or kind = 'catalogue' and retailer_id = $1)`, s.id)).n).toBe(0);
    // Once removed by the customer, it isn't added again.
    await db.query(`delete from monitored_listings where monitored_product_id = $1 and auto`, [c.monitored]); await look(); expect(await followed(c)).toEqual([]);
  });
  it("isn't followed when the page turns out to be something else", async () => { const c = await closed(), s = await store(); await db.query(`insert into store_pages values ($1, $2)`, [s.id, `https://${s.domain}/p/${c.model.toLowerCase()}`]); await db.query(`insert into store_catalogues (retailer_id, read_at, next_at) values ($1, now(), now() + interval '7 days')`, [s.id]); await look(); await run("same_model", sells(() => `Water filter for ${c.model}`)); expect(opened).toHaveLength(1); expect(await followed(c)).toEqual([]); await db.query(`delete from monitoring_jobs`); await db.query(`update store_catalogues set next_at = now() + interval '1 day'`); await look(); expect(await one(`select result from same_model_pages where listing_id = $1`, c.listing)).toEqual({ result: "different" }); });
  it("needs no visit when the same product is already known", async () => { const c = await closed(), s = await store(), p = (await one(`insert into products (name) values ('Known') returning id`)).id; await db.query(`update product_listings set product_id = $2 where id = $1`, [c.listing, p]); await db.query(`insert into product_listings (retailer_id, product_id, url, current_cents, currency, last_status, last_confirmed_at, match_status) values ($1, $2, $3, 119800, 'AUD', 'confirmed', now(), 'matched')`, [s.id, p, `https://${s.domain}/p/1`]); await look(); expect(await followed(c)).toEqual([{ retailer_id: s.id, current_cents: 119800, auto: true }]); expect(opened).toEqual([]); });
  it("never opens a store that refuses, and stops at a store that refuses its list", async () => { const c = await closed(), shut = await store("restricted"), s = await store(); await db.query(`insert into store_pages values ($1, $2)`, [shut.id, `https://${shut.domain}/p/${c.model.toLowerCase()}`]); await look(); expect((await one(`select count(*)::int as n from monitoring_jobs where kind in ('same_model', 'catalogue') and retailer_id = any ($1)`, [shut.id, c.id])).n).toBe(0); await run("catalogue", never, async () => { throw new Error("page_not_allowed"); }, s.id); expect(await one(`select error, next_at > now() + interval '29 days' as later from store_catalogues where retailer_id = $1`, s.id)).toEqual({ error: "page_not_allowed", later: true }); });
  it("says when the link shows no model, and looks for nothing", async () => { const c = await closed("gold-cast-bar"); await look(); expect(await state(c)).toBe("NO_MODEL"); expect((await one(`select count(*)::int as n from same_model_pages where listing_id = $1`, c.listing)).n).toBe(0); });
  it("keeps to the plan and to the switch", async () => {
    const small = await makeUser({ trial: true }), c = await closed(undefined, small), cap = (await one(`select sp.max_listings_per_product as n from private.entitlement($1) e join subscription_plans sp on sp.id = e.plan_id`, small.id)).n as number, p = (await one(`insert into products (name) values ('Known') returning id`)).id; await db.query(`update product_listings set product_id = $2 where id = $1`, [c.listing, p]);
    for (let i = 0; i < cap + 3; i++) { const s = await store(); await db.query(`insert into product_listings (retailer_id, product_id, url, current_cents, currency, last_status, last_confirmed_at, match_status) values ($1, $2, $3, $4, 'AUD', 'confirmed', now(), 'matched')`, [s.id, p, `https://${s.domain}/p/1`, 5000 - i]); }
    await db.query(`update system_settings set value = 'false' where key = 'elsewhere_enabled'`); try { expect(await look()).toBeNull(); expect(await followed(c)).toEqual([]); } finally { await db.query(`update system_settings set value = 'true' where key = 'elsewhere_enabled'`); }
    await look(); const f = await followed(c); expect(f).toHaveLength(Math.min(3, cap - 1)); expect(Math.min(...f.map((x) => x.current_cents))).toBe(5000 - cap - 2);
    expect((await small.client.from("unwanted_stores").select("*")).error).not.toBeNull(); expect((await small.client.from("same_model_pages").select("url")).data).toEqual([]);
  });
  it("is queued with the ordinary schedule, once at a time, and only for a tracker that can do it", async () => {
    const c = await closed(), s = await store(), p = (await one(`insert into products (name) values ('Known') returning id`)).id, due = () => db.query(`select private.enqueue_due_checks(0)`), waiting = async () => (await one(`select count(*)::int as n from monitoring_jobs where kind = 'elsewhere' and status = 'queued'`)).n;
    await db.query(`update product_listings set product_id = $2 where id = $1`, [c.listing, p]); await db.query(`insert into product_listings (retailer_id, product_id, url, current_cents, currency, last_status, last_confirmed_at, match_status) values ($1, $2, $3, 119800, 'AUD', 'confirmed', now(), 'matched')`, [s.id, p, `https://${s.domain}/p/1`]);
    await db.query(`delete from worker_heartbeats`); await db.query(`insert into worker_heartbeats values ('old', 'tracker', 'docker', now(), now(), '{"features": ["diagnose"]}')`); await due(); expect(await waiting()).toBe(0); await db.query(`delete from worker_heartbeats`);
    const t = new Turn(db, "new"); try { await t.renew("docker", { features: ["diagnose"] }); expect((await one(`select stats from worker_heartbeats`)).stats).toMatchObject({ features: ["diagnose", "elsewhere"], search: null }); await due(); await due(); expect(await waiting()).toBe(1); } finally { await t.release(); }
    await run("elsewhere", never); expect(await followed(c)).toEqual([{ retailer_id: s.id, current_cents: 119800, auto: true }]); expect(await one(`select status from monitoring_jobs where kind = 'elsewhere'`)).toEqual({ status: "succeeded" }); await due(); expect(await one(`select count(*)::int as n from monitoring_jobs where kind = 'elsewhere'`)).toEqual({ n: 0 });
  });
});
