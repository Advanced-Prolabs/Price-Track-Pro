import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, makeUser, watch } from "../../../tests/db/helpers";
import { runJob, type Extractor, type Job } from "../src/jobs";
import { googleSearch, searchFromEnv, type SearchProvider } from "../src/research";
import { describeAlert } from "../src/record";
import { emptyResult, parseGoogle } from "@ptp/engine";

type U = Awaited<ReturnType<typeof makeUser>>;
let n = 0, u: U; const asked: { query: string; site: string | null }[] = [];
const one = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows[0];
const setting = (k: string, v: string) => db.query(`update system_settings set value = $2::jsonb where key = $1`, [k, v]);
beforeAll(async () => { u = await makeUser({ plan: "pro" }); });
beforeEach(async () => { asked.length = 0; await db.query(`delete from monitoring_jobs`); await db.query(`delete from search_requests`); await setting("research_monthly_requests", "9000"); await setting("research_alert_confidence", "95");
  await db.query(`insert into worker_heartbeats (worker_id, kind, version, started_at, last_seen_at, stats) values ('research-test', 'tracker', 'test', now(), now(), '{"search": "google"}') on conflict (worker_id) do update set last_seen_at = now(), stats = excluded.stats`); });
afterAll(async () => { await db.query(`delete from worker_heartbeats where worker_id = 'research-test'`); await db.end(); });

/** A store that refuses automatic visits, with one followed page nobody could read. */
async function blocked(o: { access?: string; cents?: number; ago?: string } = {}) {
  const domain = `res${Date.now()}x${n++}.com.au`, id = (await one(`insert into retailers (name, homepage) values ($1, $2) returning id`, domain, `https://${domain}`)).id as string;
  await db.query(`insert into retailer_domains values ($1, $2)`, [domain, id]); await db.query(`insert into retailer_access_policies (retailer_id, access, min_delay_seconds) values ($1, $2, 1)`, [id, o.access ?? "restricted"]); await db.query(`insert into retailer_adapters (retailer_id) values ($1)`, [id]);
  const url = `https://${domain}/products/acme-coffee-machine-ab45086t`, listing = (await one(`insert into product_listings (retailer_id, url, next_check_at, current_cents, currency, last_confirmed_at, last_status) values ($1, $2, now(), $3::int, 'AUD', case when $3::int is null then null else now() - $4::interval end, 'blocked') returning id`, id, url, o.cents ?? null, o.ago ?? "3 days")).id as string;
  return { id, domain, url, listing, monitored: await watch(u.id, [listing], null, 60) };
}
type S = Awaited<ReturnType<typeof blocked>>;
const answer = (...r: { url: string; title?: string; snippet?: string; offer?: string }[]) => ({ results: r.map((x) => ({ document: { derivedStructData: { link: x.url, title: x.title ?? "Acme Coffee Machine AB45086T", snippets: [{ snippet: x.snippet ?? "Now $500. In stock." }], ...(x.offer ? { pagemap: { offer: [{ price: x.offer, pricecurrency: "AUD" }] } } : {}) } } })) });
const says = (f: (q: string) => unknown): SearchProvider => ({ name: "google", label: "Google Search", read: parseGoogle, search: async (q) => { asked.push(q); return f(q.query); } });
const never: Extractor = async () => { throw new Error("the store was visited"); };
const go = async (s: S, p: SearchProvider | null, x: { manual?: boolean; attempts?: number } = {}) => { const j = (await db.query(`insert into monitoring_jobs (kind, listing_id, status, attempts, max_attempts, payload) values ('research', $1, 'running', $2, 3, $3) returning *`, [s.listing, x.attempts ?? 3, JSON.stringify(x.manual ? { manual: true } : {})])).rows[0] as Job; await runJob(db, j, never, undefined, undefined, undefined, undefined, p); return j.id; };
const page = (s: S) => one(`select l.*, public.monitoring_state(l) as state from product_listings l where id = $1`, s.listing), seen = async (s: S) => (await db.query(`select * from price_observations where listing_id = $1 order by observed_at`, [s.listing])).rows;

describe("a store that can't be read", () => {
  it("is searched by itself, without a visit, and keeps where the price came from", async () => {
    const s = await blocked(); expect((await page(s)).state).toBe("unavailable");
    await db.query(`select private.enqueue_research(100)`); expect(await one(`select status, kind from monitoring_jobs where listing_id = $1`, s.listing)).toEqual({ status: "queued", kind: "research" }); await db.query(`delete from monitoring_jobs`);
    const job = await go(s, says(() => answer({ url: s.url }))); expect(asked).toEqual([{ query: '"AB45086T"', site: s.domain }]);
    const l = await page(s); expect(l.state).toBe("searched"); expect(l.current_cents).toBeNull(); expect(l.last_confirmed_at).toBeNull(); expect(l.last_status).toBe("blocked");
    expect(l.research).toMatchObject({ state: "FOUND", price: { cents: 50000, currency: "AUD", evidence: "GOOGLE_INDEXED_PRICE", match: 99, url: s.url, source: "Google Search", query: '"AB45086T"' } });
    const [o] = await seen(s); expect(o).toMatchObject({ job_id: job, status: "probable", amount_cents: 50000, channel: "search", method: "api", source_url: s.url, adapter_id: "search:google" }); expect(o.provenance.candidates[0]).toMatchObject({ url: s.url, cents: 50000, rejected: null });
    expect((await one(`select count(*)::int as n from price_history_aggregates where listing_id = $1`, s.listing)).n).toBe(0); expect(await one(`select status, results from search_requests where listing_id = $1`, s.listing)).toEqual({ status: "ok", results: 1 });
    // Searched already today, so it isn't queued again.
    await db.query(`select private.enqueue_research(100)`); expect((await one(`select count(*)::int as n from monitoring_jobs where listing_id = $1 and status = 'queued'`, s.listing)).n).toBe(0);
  });
  it("is searched after a refusal at a store that is open, and not while the store can be read", async () => {
    const a = await blocked({ access: "unreviewed" }), b = await blocked({ access: "unreviewed", cents: 40000, ago: "1 hour" }), c = await blocked({ access: "disabled" }); await db.query(`update product_listings set last_status = 'confirmed' where id = $1`, [b.listing]);
    await db.query(`select private.enqueue_research(100)`); const q = (await db.query(`select listing_id from monitoring_jobs where kind = 'research'`)).rows.map((r) => r.listing_id); expect(q).toContain(a.listing); expect(q).not.toContain(b.listing); expect(q).not.toContain(c.listing);
  });
  it("asks more only while the answer is missing", async () => { const s = await blocked(); await go(s, says((q) => (/price/.test(q) ? answer({ url: s.url }) : { results: [] }))); expect(asked).toHaveLength(2); expect((await page(s)).research.price.cents).toBe(50000); });
  it("uses a recent answer again, and asks afresh when a person asks", async () => { const s = await blocked(), p = says(() => answer({ url: s.url })); await go(s, p); await go(s, p); expect(asked).toHaveLength(1); await go(s, p, { manual: true }); expect(asked).toHaveLength(2); expect(await seen(s)).toHaveLength(1); });
  it("keeps the older price, and says so, when a later search ends without one", async () => {
    const s = await blocked(); await go(s, says(() => answer({ url: s.url }))); const at = (await page(s)).research.price.at; await go(s, says(() => ({ results: [] })), { manual: true });
    expect((await page(s)).research).toMatchObject({ state: "NO_RELEVANT_RESULTS", price: { cents: 50000, at } }); expect((await one(`select reason from extraction_diagnostics where listing_id = $1 order by created_at desc limit 1`, s.listing)).reason).toBe("NO_RELEVANT_RESULTS");
  });
  it("records a conflict without choosing", async () => { const s = await blocked(), b = `https://${s.domain}/p/`; await go(s, says(() => answer({ url: `${b}ab45086t-1`, snippet: "Now $500" }, { url: `${b}ab45086t-2`, snippet: "Now $700" }))); expect((await page(s)).research).toMatchObject({ state: "CONFLICTING_PRICES", price: null }); expect(await seen(s)).toHaveLength(0); expect((await one(`select detail from extraction_diagnostics where listing_id = $1`, s.listing)).detail.candidates).toHaveLength(2); });
});

describe("a price read at the store", () => {
  it("is never replaced by a search", async () => { const s = await blocked({ cents: 48000 }); await go(s, says(() => answer({ url: s.url }))); const l = await page(s); expect(l).toMatchObject({ current_cents: 48000, state: "searched" }); expect(l.previous_cents).toBeNull(); });
  it("takes over as soon as it is newer", async () => {
    const s = await blocked({ access: "unreviewed" }); await go(s, says(() => answer({ url: s.url })));
    const j = (await db.query(`insert into monitoring_jobs (kind, listing_id, status, attempts, max_attempts) values ('monitor', $1, 'running', 1, 3) returning *`, [s.listing])).rows[0] as Job;
    await runJob(db, j, async () => ({ result: emptyResult(s.url, "confirmed", null, { amountCents: 51000, currency: "AUD", stock: "in_stock", confidence: { score: 90, signals: [], agreement: 15, penalties: [] } }), httpStatus: 200, retryAfterSeconds: null }));
    expect(await page(s)).toMatchObject({ current_cents: 51000, last_status: "confirmed", state: "active" }); expect((await seen(s)).map((o) => o.channel)).toContain("search");
  });
});

describe("limits and failures", () => {
  it("says when the search service fails, tries again later, and touches nothing else", async () => {
    const s = await blocked(), down = says(() => { throw new Error("HTTP 503 UNAVAILABLE"); }), id = await go(s, down, { attempts: 1 }); expect((await one(`select status from monitoring_jobs where id = $1`, id)).status).toBe("queued"); await db.query(`delete from monitoring_jobs`);
    const before = await page(s); await go(s, down); const l = await page(s); expect(l.research).toMatchObject({ state: "GOOGLE_SEARCH_UNAVAILABLE", price: null }); expect(l.consecutive_failures).toBe(before.consecutive_failures); expect(l.next_check_at).toEqual(before.next_check_at); expect(l.state).toBe("unavailable"); expect((await one(`select error from search_requests where listing_id = $1 limit 1`, s.listing)).error).toBe("HTTP 503 UNAVAILABLE");
  });
  it("stops at the month's allowance", async () => { const s = await blocked(); await setting("research_monthly_requests", "0"); await go(s, says(() => answer({ url: s.url })), { attempts: 1 }); expect(asked).toHaveLength(0); expect((await page(s)).research.state).toBe("GOOGLE_SEARCH_UNAVAILABLE"); });
  it("does nothing without a search service", async () => { const s = await blocked(), id = await go(s, null); expect((await one(`select status from monitoring_jobs where id = $1`, id)).status).toBe("cancelled"); await db.query(`update worker_heartbeats set stats = '{}' where kind = 'tracker'`); expect((await one(`select private.enqueue_research(100) as n`)).n).toBe(0); expect((await u.client.rpc("research_price", { p_listing: s.listing })).error?.message).toBe("research_off"); });
  it("lets only a follower ask, once at a time and not without end", async () => {
    const s = await blocked(), other = await makeUser({ plan: "pro" }), ask = async (x: U) => (await x.client.rpc("research_price", { p_listing: s.listing })).error?.message ?? "ok"; expect(await ask(other)).toBe("not_found"); expect(await ask(u)).toBe("ok"); expect(await ask(u)).toBe("research_busy"); await db.query(`delete from monitoring_jobs`);
    for (let i = 0; i < 6; i++) await db.query(`insert into search_requests (listing_id, job_id, provider, query, site) values ($1, gen_random_uuid(), 'google', 'q', 'x')`, [s.listing]); expect(await ask(u)).toBe("research_limit"); expect((await other.client.from("search_requests").select("id")).data).toEqual([]);
  });
});

describe("alerts", () => {
  const alerts = async (s: S) => (await db.query(`select title, body from notification_events where link = $1`, [`/products/${s.monitored}`])).rows;
  const rule = (s: S) => db.query(`insert into monitoring_rules (monitored_product_id, type, scope, threshold_cents, channels) values ($1, 'price_below', 'any', 60000, '{in_app}')`, [s.monitored]);
  it("aren't sent for an ordinary search price", async () => { const s = await blocked(); await rule(s); await go(s, says(() => answer({ url: s.url }))); expect(await alerts(s)).toEqual([]); });
  it("are sent above the chosen confidence, and say the store didn't confirm it", async () => { const s = await blocked(); await rule(s); await setting("research_alert_confidence", "80"); await go(s, says(() => answer({ url: s.url }))); const [a, ...rest] = await alerts(s); expect(a!.body).toContain("haven't confirmed it at the store"); await go(s, says(() => answer({ url: s.url })), { manual: true }); expect(rest).toEqual([]); expect(await alerts(s)).toHaveLength(1); });
  it("keeps the usual words for a confirmed price", () => expect(describeAlert({ item: "X", retailer: "Y", type: "price_below", price_cents: 100, previous_cents: null }).body).not.toMatch(/search/));
});

describe("Google's address", () => {
  const app = "projects/demo-project/locations/global/collections/default_collection/engines/prices";
  it("sends the key in a header only, and asks about one store", async () => {
    let sent: { url: string; init: RequestInit } | null = null; const p = googleSearch(app, "secret-key", (async (url: string, init: RequestInit) => { sent = { url, init }; return new Response("{}"); }) as typeof fetch); await p.search({ query: '"AB1"', site: "a.com.au" });
    expect(sent!.url).toBe(`https://discoveryengine.googleapis.com/v1/${app}/servingConfigs/default_search:searchLite`); expect(sent!.init.headers).toMatchObject({ "x-goog-api-key": "secret-key" }); expect(String(sent!.init.body)).not.toContain("secret-key"); expect(JSON.parse(String(sent!.init.body))).toMatchObject({ query: '"AB1"', filter: 'siteSearch:"https://a.com.au"' });
  });
  it("reports a refusal without the key", async () => { const p = googleSearch(app, "secret-key", (async () => new Response(JSON.stringify({ error: { status: "PERMISSION_DENIED", message: "secret-key" } }), { status: 403 })) as typeof fetch); await expect(p.search({ query: "a", site: null })).rejects.toThrow(/^HTTP 403 PERMISSION_DENIED$/); });
  it("is off without both settings and refuses a wrong app name", () => { expect(searchFromEnv({ SEARCH_GOOGLE_KEY: "k" } as never)).toBeNull(); expect(() => googleSearch("my-app", "k")).toThrow(/SEARCH_GOOGLE_APP/); });
});
