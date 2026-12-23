import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { emptyIdentity, emptyResult, type ExtractionResult } from "@ptp/engine";
import { db, makeAdmin, makeUser, watch } from "../../../tests/db/helpers";
import { runJob, type ExtractionRequest, type Extractor, type Job } from "../src/jobs";
import type { Attempt, Downloader } from "../src/sources";

type U = Awaited<ReturnType<typeof makeAdmin>>;
let ops: U, n = 0; const asked: ExtractionRequest[] = [];
beforeAll(async () => { ops = await makeAdmin("operations_admin"); });
beforeEach(async () => { asked.length = 0; await db.query(`delete from monitoring_jobs`); await db.query(`update data_sources set enabled = false`); });
afterAll(() => db.end());
const one = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows[0];
const rpc = async (fn: string, args: object, u: { client: U["client"] } = ops) => { const r = await u.client.rpc(fn, args); return r.error ? { error: r.error.message } : r.data; };
async function store() {
  const domain = `src${Date.now()}x${n++}.com`, id = (await one(`insert into retailers (name, homepage) values ($1, $2) returning id`, domain, `https://${domain}`)).id as string;
  await db.query(`insert into retailer_domains values ($1, $2)`, [domain, id]); await db.query(`insert into retailer_access_policies (retailer_id, min_delay_seconds) values ($1, 1)`, [id]); await db.query(`insert into retailer_adapters (retailer_id) values ($1)`, [id]);
  const url = `https://${domain}/products/lamp`, listing = (await one(`insert into product_listings (retailer_id, url, title, next_check_at) values ($1, $2, 'Acme Lamp LX100', now()) returning id`, id, url)).id as string;
  return { id, domain, listing, url };
}
const res = (cents: number | null, x: Partial<ExtractionResult> = {}) => emptyResult("https://x.example/", cents === null ? "extraction_failed" : "confirmed", cents === null ? "no_price" : null, { amountCents: cents, currency: cents === null ? null : "AUD", product: { ...emptyIdentity(), name: "Acme Lamp LX100" }, stock: "in_stock", method: "static", confidence: { score: 80, signals: [], agreement: 15, penalties: [] }, ...x });
const at = (method: Attempt["method"], cents: number | null, agreed: boolean | null = null, ms = 500): Attempt => ({ method, ok: cents !== null, reason: cents === null ? "no_price" : null, cents, confidence: cents ? 80 : 0, ms, agreed });
const say = (r: ExtractionResult, attempts: Attempt[] = [], publicData: object | null = null): Extractor => async (q) => { asked.push(q); return { result: { ...r, url: q.url }, httpStatus: 200, retryAfterSeconds: null, insight: { structure: null, readiness: null, browserMs: 0, requests: 1, bytes: 1, shot: null, snapshot: null, proposal: null, test: null, channel: (attempts.at(-1)?.method ?? "page"), attempts, publicData } as never }; };
const take = async (listing: string, attempts = 4) => (await db.query(`insert into monitoring_jobs (kind, listing_id, status, attempts, max_attempts) values ('monitor', $1, 'running', $2, 4) returning *`, [listing, attempts])).rows[0] as Job;
const check = async (listing: string, ex: Extractor, d?: Downloader, attempts = 4) => { const j = await take(listing, attempts); await runJob(db, j, ex, undefined, undefined, d); return j.id; };
const state = async (listing: string) => (await one(`select public.monitoring_state(l) as s from product_listings l where id = $1`, listing)).s;
const never: Extractor = async () => { throw new Error("the store was visited"); };
const save = (p: object, id: string | null = null) => rpc("admin_save_data_source", { p_id: id, p, p_reason: "test source" });
const drain = async (d: Downloader) => { for (;;) { const j = (await db.query(`update monitoring_jobs set status = 'running', attempts = attempts + 1 where id = (select id from monitoring_jobs where kind in ('feed', 'human') and status = 'queued' limit 1) returning *`)).rows[0] as Job | undefined; if (!j) return; await runJob(db, j, never, undefined, undefined, d); } };

describe("choosing a source", () => {
  it("compares first, then uses the cheap source alone, and goes back to the browser after a disagreement", async () => {
    const s = await store(); await check(s.listing, say(res(5000), [at("page", 5000, true), at("browser", 5000, null, 7000)])); expect(asked[0]).toMatchObject({ order: ["page", "browser"], compare: true, currentCents: null });
    await check(s.listing, say(res(5000), [at("page", 5000)])); expect(asked[1]).toMatchObject({ order: ["page", "browser"], compare: false, currentCents: 5000 });
    await db.query(`update retailer_sources set agreed_at = now() - interval '25 hours' where retailer_id = $1`, [s.id]); await check(s.listing, say(res(5000), [at("page", 4000, false), at("browser", 5000)])); expect(asked[2]).toMatchObject({ compare: true });
    await check(s.listing, say(res(5000), [at("browser", 5000)])); expect(asked[3]).toMatchObject({ order: ["browser"], compare: false });
    expect(await one(`select runs, ok, agreed, disagreed from source_daily where retailer_id = $1 and method = 'page'`, s.id)).toEqual({ runs: 3, ok: 3, agreed: 1, disagreed: 1 });
  });
  it("remembers a shop's public product data and an administrator's switch", async () => {
    const s = await store(), pd = { platform: "shopify", currency: "AUD" }; await check(s.listing, say(res(5000), [at("browser", 5000)], pd)); await check(s.listing, say(res(5000), [at("public_data", 5000, true), at("browser", 5000)])); expect(asked[1]).toMatchObject({ order: ["public_data", "browser"], publicData: pd, compare: true });
    expect(await rpc("admin_set_source", { p_retailer: s.id, p_method: "public_data", p_on: false, p_reason: "not wanted" })).toBeNull(); await check(s.listing, say(res(5000))); expect(asked[2]!.order).toEqual(["page", "browser"]);
  });
});

describe("feeds and providers", () => {
  const csv = (url: string, price: string) => `id,title,link,price,sale_price,availability,gtin\n1,"Acme Lamp, LX100",${url},99.00 AUD,${price} AUD,in stock,\n2,No price,https://x.example/a,,,in stock,\n`;
  it("needs a written reason why the source may be used", async () => { expect(await save({ kind: "feed", name: "Feed", url: "https://feeds.example/a.csv", basis: "ok" })).toEqual({ error: "basis_required" }); expect(await save({ kind: "feed", name: "Feed", url: "http://feeds.example/a.csv", basis: "Accepted affiliate terms" })).toEqual({ error: "bad_input" }); });
  it("reads a price from the store's feed while the store itself is closed to us", async () => {
    const s = await store(), u = await makeUser({ plan: "pro" }); await watch(u.id, [s.listing], null, 5); await db.query(`update retailer_access_policies set access = 'restricted' where retailer_id = $1`, [s.id]); expect(await state(s.listing)).toBe("unavailable");
    const id = await save({ kind: "feed", name: "Store feed", retailer_id: s.id, url: "https://feeds.example/a.csv", basis: "Accepted affiliate terms", secret_name: "STORE_KEY", enabled: true }); let price = "79.00";
    const d: Downloader = async (q) => { expect(q).toMatchObject({ secret: "STORE_KEY", header: "authorization" }); return { status: 200, body: csv(s.url, price) }; };
    await db.query(`select private.enqueue_due_checks(50)`); await drain(d); expect(await one(`select items, last_error from data_sources where id = $1`, id)).toEqual({ items: 1, last_error: "1 without a price" });
    await db.query(`select private.enqueue_due_checks(50)`); expect(await one(`select retailer_id from monitoring_jobs where listing_id = $1`, s.listing)).toEqual({ retailer_id: null }); await db.query(`delete from monitoring_jobs`);
    await check(s.listing, never, d); expect(await one(`select current_cents, original_cents, last_status from product_listings where id = $1`, s.listing)).toEqual({ current_cents: 7900, original_cents: 9900, last_status: "confirmed" }); expect(await state(s.listing)).toBe("active");
    expect(await one(`select channel, method from price_observations where listing_id = $1`, s.listing)).toEqual({ channel: "feed", method: "api" }); expect((await one(`select visits from adapter_health_daily where retailer_id = $1`, s.id)).visits).toBe(0);
    // The new price in the feed makes the page due again.
    price = "74.00"; await db.query(`update product_listings set next_check_at = now() + interval '1 day' where id = $1`, [s.listing]); await db.query(`update data_sources set last_run_at = now() - interval '2 hours' where id = $1`, [id]); await db.query(`select private.enqueue_due_checks(50)`); await drain(d); await check(s.listing, never, d); expect((await one(`select current_cents from product_listings where id = $1`, s.listing)).current_cents).toBe(7400);
    // The store's off switch stops the feed as well.
    expect(await rpc("admin_store_switch", { p_id: s.id, p_on: false, p_reason: "stop all" })).toBeNull(); expect(await state(s.listing)).toBe("unavailable"); expect((await one(`select private.has_source($1) as ok`, s.id)).ok).toBe(false);
  });
  it("asks a data provider after the store refused, never past the daily allowance", async () => {
    const s = await store(); await db.query(`update product_listings set identity = '{"name":"Acme Lamp LX100","gtins":["9312345678907"]}' where id = $1`, [s.listing]);
    await save({ kind: "provider", name: "Price data", retailer_id: s.id, url: "https://api.example/p?ean={gtin}", format: "json", mapping: { items: "offers", price: "amount", url: "link" }, currency: "AUD", basis: "Paid plan, terms allow this", daily_limit: 1, price_per_call_cents: 2, enabled: true });
    const calls: string[] = [], d: Downloader = async (q) => { calls.push(q.url); return { status: 200, body: JSON.stringify({ offers: [{ amount: 88.5, link: s.url }, { amount: 70, link: "https://other.example/x" }] }) }; };
    await check(s.listing, say(res(null, { status: "blocked", reason: "access_denied" }), [{ ...at("page", null), reason: "access_denied" }]), d); expect(calls).toEqual(["https://api.example/p?ean=9312345678907"]);
    expect(await one(`select current_cents, last_status from product_listings where id = $1`, s.listing)).toEqual({ current_cents: 8850, last_status: "confirmed" }); expect((await one(`select blocked_until > now() as b from retailer_access_policies where retailer_id = $1`, s.id)).b).toBe(true); expect(Number((await one(`select cost_cents from source_daily where retailer_id = $1 and method = 'provider'`, s.id)).cost_cents)).toBe(2);
    await check(s.listing, never, d); expect(calls).toHaveLength(1);
  });
});

describe("failures and recovery", () => {
  it("tries a passing problem again with a growing wait, and records how it was solved", async () => {
    const s = await store(), id = await check(s.listing, say(res(null, { reason: "render_failed" }), [at("browser", null)]), undefined, 1); const j = await one(`select * from monitoring_jobs where id = $1`, id); expect(j).toMatchObject({ status: "queued", payload: { again: true, change: "new_browser" } }); expect(j.run_at.getTime() - Date.now()).toBeGreaterThan(15_000);
    await db.query(`update monitoring_jobs set status = 'running', attempts = 2 where id = $1`, [id]); await runJob(db, { ...j, attempts: 2 }, say(res(5000), [at("browser", 5000)])); expect(asked[1]).toMatchObject({ patient: true, compare: true });
    expect(await one(`select category, outcome, recovered_by, times from failure_events where listing_id = $1`, s.listing)).toEqual({ category: "rendering_failure", outcome: "recovered", recovered_by: "browser", times: 1 });
  });
  it("never repeats a refused visit, and tells the administrators once a day", async () => {
    const s = await store(), id = await check(s.listing, say(res(null, { status: "blocked", reason: "challenge" }), [at("page", null)]), undefined, 1); expect((await one(`select status from monitoring_jobs where id = $1`, id)).status).toBe("failed"); await db.query(`update retailer_access_policies set blocked_until = null where retailer_id = $1`, [s.id]); await check(s.listing, say(res(null, { status: "blocked", reason: "challenge" })), undefined, 1);
    expect((await db.query(`select category, outcome from failure_events where listing_id = $1`, [s.listing])).rows).toEqual([{ category: "captcha", outcome: "stopped" }, { category: "captcha", outcome: "stopped" }]); expect((await db.query(`select title from notification_events where user_id = $1 and link = $2`, [ops.id, `/admin/browser/compatibility/${s.id}`])).rows).toEqual([{ title: `${s.domain} doesn't allow automatic checks` }]);
  });
  it("shows each page's true state", async () => {
    const s = await store(); expect(await state(s.listing)).toBe("pending"); await check(s.listing, say(res(null))); expect(await state(s.listing)).toBe("pending"); await check(s.listing, say(res(5000))); expect(await state(s.listing)).toBe("active");
    await check(s.listing, say(res(null))); expect(await state(s.listing)).toBe("trouble"); await check(s.listing, say(res(null, { status: "product_unavailable", reason: "not_found" }))); expect(await state(s.listing)).toBe("gone"); await check(s.listing, say(res(5000))); await db.query(`update product_listings set next_check_at = now() - interval '1 hour' where id = $1`, [s.listing]); expect(await state(s.listing)).toBe("delayed");
  });
});

describe("people and administration", () => {
  const seen = (s: { listing: string }, x: object = {}) => rpc("admin_record_observation", { p_listing: s.listing, p_cents: 6500, p_stock: "in_stock", p_seen_at: new Date(Date.now() - 3_600_000).toISOString(), p_via: "phone", p_reference: "Spoke to the Richmond store", p_same_product: true, p_reason: "store refuses visits", ...x });
  it("records a price a person saw with where and when, without reopening the store", async () => {
    const s = await store(); await db.query(`update retailer_access_policies set access = 'restricted' where retailer_id = $1`, [s.id]);
    expect(await seen(s, { p_same_product: false })).toEqual({ error: "confirm_product" }); expect(await seen(s, { p_seen_at: "2020-01-01" })).toEqual({ error: "bad_time" }); expect(await seen(s, { p_via: "guess" })).toEqual({ error: "bad_input" }); expect(await seen(s)).toBeNull(); await drain(async () => ({ status: 200, body: "" }));
    const o = await one(`select channel, amount_cents, provenance, now() - observed_at > interval '50 minutes' as earlier from price_observations where listing_id = $1`, s.listing); expect(o).toMatchObject({ channel: "human", amount_cents: 6500, earlier: true, provenance: { via: "phone", reference: "Spoke to the Richmond store" } });
    expect(await state(s.listing)).toBe("unavailable"); await db.query(`update product_listings set next_check_at = now() where id = $1`, [s.listing]); const u = await makeUser({ plan: "pro" }); await watch(u.id, [s.listing]); await db.query(`select private.enqueue_due_checks(50)`); expect((await db.query(`select 1 from monitoring_jobs where listing_id = $1 and status = 'queued'`, [s.listing])).rowCount).toBe(0);
  });
  it("gives administrators the compatibility picture, and keeps it from others", async () => {
    const s = await store(), u = await makeUser({ plan: "pro" }); await watch(u.id, [s.listing]); for (let i = 0; i < 3; i++) await check(s.listing, say(res(5000), [at("page", 5000)])); expect(await rpc("admin_record_access", { p_retailer: s.id, p_recurring: "available", p_note: "On Commission Factory", p_reason: "looked it up" })).toBeNull();
    const c = await rpc("admin_compatibility", { p_id: s.id }) as { stores: Record<string, unknown>[]; products: Record<string, unknown>[] }; expect(c.stores[0]).toMatchObject({ status: "works", using: "page", recurring_source: "available", pages: { active: 1 } }); expect(c.stores[0]!.sources).toEqual([expect.objectContaining({ method: "page", runs: 3, ok: 3, avg_ms: 500, confidence: 80 })]); expect(c.products).toHaveLength(1);
    expect(await rpc("admin_compatibility", {}, u)).toEqual({ error: "forbidden" }); expect(await rpc("admin_store_switch", { p_id: s.id, p_on: false, p_reason: "nope" }, u)).toEqual({ error: "forbidden" }); for (const t of ["retailer_sources", "data_sources", "source_items", "failure_events", "source_daily"]) expect((await u.client.from(t).select("*")).data ?? []).toEqual([]);
    expect(await rpc("admin_store_switch", { p_id: s.id, p_on: false, p_reason: "stop" })).toBeNull(); expect((await rpc("admin_compatibility", { p_id: s.id }) as typeof c).stores[0]!.status).toBe("off"); expect(await rpc("admin_store_switch", { p_id: s.id, p_on: false, p_reason: "stop" })).toEqual({ error: "no_change" });
  });
  it("offers the same product at a store that works, only to its owner", async () => {
    const a = await store(), b = await store(), u = await makeUser({ plan: "pro" }), other = await makeUser({ plan: "pro" }), m = await watch(u.id, [a.listing]); await db.query(`update monitored_products set name = 'Acme Lamp LX100' where id = $1`, [m]); await check(b.listing, say(res(4900))); await db.query(`update retailer_access_policies set access = 'restricted' where retailer_id = $1`, [a.id]);
    const got = await rpc("alternatives", { p_monitored: m }, u) as { listing_id: string; current_cents: number }[]; expect(got.map((x) => x.listing_id)).toContain(b.listing); expect(got.every((x) => x.listing_id !== a.listing)).toBe(true); expect(await rpc("alternatives", { p_monitored: m }, other)).toEqual([]);
  });
});
