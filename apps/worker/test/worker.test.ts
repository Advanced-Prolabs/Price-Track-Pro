import { X509Certificate } from "node:crypto";
import { databaseSsl } from "../src/ssl";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { emptyIdentity, emptyResult, type ExtractionResult } from "@ptp/engine";
import { db, makeListing, makeUser, watch } from "../../../tests/db/helpers";
import { runJob, type Extractor, type Job } from "../src/jobs";
import { dispatch, SendError, toEmail, toSms, type Message } from "../src/notify";
import { quietUntil } from "../src/record";

afterAll(() => db.end());
const drill = { ...emptyIdentity(), name: "Makita DHP484T Drill", brand: "Makita", model: "DHP484T" };
const reading = (cents: number | null, x: Partial<ExtractionResult> = {}): ExtractionResult => emptyResult("https://www.jbhifi.com.au/products/d", cents === null ? "extraction_failed" : "confirmed", cents === null ? "no_price" : null,
  { amountCents: cents, currency: cents === null ? null : "AUD", product: drill, stock: "in_stock", method: "static", confidence: { score: 60, signals: [], agreement: 15, penalties: [] }, ...x });
const say = (r: ExtractionResult, retry: number | null = null): Extractor => async (q) => ({ result: { ...r, url: q.url }, httpStatus: 200, retryAfterSeconds: retry });
const job = async (listingId: string, x: Partial<Job> = {}) => (await db.query(`insert into monitoring_jobs (kind, listing_id, status, attempts, max_attempts) values ('monitor', $1, 'running', $2, $3) returning *`, [listingId, x.attempts ?? 1, x.max_attempts ?? 4])).rows[0] as Job;
const check = async (listingId: string, r: ExtractionResult, retry: number | null = null) => { const j = await job(listingId, { attempts: 4 }); await runJob(db, j, say(r, retry)); return j; };
const one = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows[0];
const count = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rowCount;
const rule = (m: string, type: string, x: Record<string, unknown> = {}) => { const o: Record<string, unknown> = { monitored_product_id: m, type, cooldown_hours: 0, ...x }, k = Object.keys(o); return one(`insert into monitoring_rules (${k.join(",")}) values (${k.map((_, i) => `$${i + 1}`).join(",")}) returning id`, ...Object.values(o)); };
beforeEach(async () => { await db.query(`update retailer_access_policies set blocked_until = null`); await db.query(`delete from monitoring_jobs`); });

describe("recording prices", () => {
  it("saves a confirmed price, history and the first tracked price", async () => {
    const u = await makeUser({ plan: "pro" }), l = await makeListing({ cents: null }); const m = await watch(u.id, [l.listingId]);
    await check(l.listingId, reading(100000)); await check(l.listingId, reading(90000));
    expect(await one(`select current_cents, previous_cents, low_cents, high_cents, consecutive_failures from product_listings where id = $1`, l.listingId)).toEqual({ current_cents: 90000, previous_cents: 100000, low_cents: 90000, high_cents: 100000, consecutive_failures: 0 });
    expect(await one(`select min_cents, max_cents, close_cents, observations from price_history_aggregates where listing_id = $1`, l.listingId)).toEqual({ min_cents: 90000, max_cents: 100000, close_cents: 90000, observations: 2 });
    expect((await one(`select start_cents from monitored_listings where monitored_product_id = $1`, m)).start_cents).toBe(100000);
  });
  it("does nothing the second time a job is delivered", async () => {
    const l = await makeListing({ cents: null }); const j = await check(l.listingId, reading(100000)); await runJob(db, j, say(reading(50000)));
    expect(await count(`select 1 from price_observations where listing_id = $1`, l.listingId)).toBe(1); expect((await one(`select current_cents from product_listings where id = $1`, l.listingId)).current_cents).toBe(100000);
  });
  it("holds a suspicious price, alerts nobody, and accepts it only after a second reading", async () => {
    const u = await makeUser({ plan: "pro" }), l = await makeListing({ cents: null }); const m = await watch(u.id, [l.listingId]);
    await check(l.listingId, reading(129900)); await rule(m, "price_below", { threshold_cents: 90000 });
    await check(l.listingId, reading(64900));
    expect(await one(`select current_cents, held_cents, last_status, next_check_at < now() + interval '13 hours' as soon from product_listings where id = $1`, l.listingId)).toEqual({ current_cents: 129900, held_cents: 64900, last_status: "price_changed_unexpectedly", soon: true });
    expect(await count(`select 1 from alerts where user_id = $1`, u.id)).toBe(0);
    await check(l.listingId, reading(64900));
    expect((await one(`select current_cents from product_listings where id = $1`, l.listingId)).current_cents).toBe(64900); expect(await count(`select 1 from alerts where user_id = $1`, u.id)).toBe(1);
  });
  it("never accepts a misplaced decimal point", async () => {
    const l = await makeListing({ cents: null }); await check(l.listingId, reading(129900)); for (let i = 0; i < 4; i++) await check(l.listingId, reading(1299));
    expect(await one(`select current_cents, low_cents from product_listings where id = $1`, l.listingId)).toEqual({ current_cents: 129900, low_cents: 129900 });
  });
  it("keeps unverified and failed readings out of history", async () => {
    const l = await makeListing({ cents: null }); await check(l.listingId, reading(100000, { status: "unverified" })); await check(l.listingId, reading(null));
    expect(await count(`select 1 from price_history_aggregates where listing_id = $1`, l.listingId)).toBe(0); expect((await one(`select current_cents, consecutive_failures from product_listings where id = $1`, l.listingId))).toEqual({ current_cents: null, consecutive_failures: 1 });
    expect(await count(`select 1 from extraction_diagnostics where listing_id = $1`, l.listingId)).toBe(2);
  });
});

describe("how often a page is checked", () => {
  it("follows the plan and the store, and writes an unchanged price once", async () => {
    const u = await makeUser({ plan: "basic" }), l = await makeListing({ cents: null }); await watch(u.id, [l.listingId], null, 5);
    for (let i = 0; i < 4; i++) await check(l.listingId, reading(100000));
    expect(await one(`select round(extract(epoch from next_check_at - last_checked_at) / 60)::int as mins, last_confirmed_at = last_checked_at as fresh from product_listings where id = $1`, l.listingId)).toEqual({ mins: expect.toSatisfy((m: number) => m >= 360 && m <= 378), fresh: true });
    const wait = async (plan: string, store: number) => { const u = await makeUser({ plan }), l = await makeListing({ cents: null }); await db.query(`update retailer_access_policies set min_interval_minutes = $2 where retailer_id = $1`, [l.retailerId, store]); await watch(u.id, [l.listingId], null, 5); await check(l.listingId, reading(100000)); return (await one(`select round(extract(epoch from next_check_at - last_checked_at) / 60)::int as m from product_listings where id = $1`, l.listingId)).m; };
    // Up to 5% is added, so pages aren't read in step.
    for (const [plan, store, least] of [["premium", 60, 60], ["premium", 5, 15], ["pro", 120, 120]] as const) { const m = await wait(plan, store); expect(m).toBeGreaterThanOrEqual(least); expect(m).toBeLessThanOrEqual(Math.ceil(least * 1.05)); } await db.query(`update retailer_access_policies set min_interval_minutes = 60 where retailer_id = $1`, [l.retailerId]);
    expect(await count(`select 1 from price_observations where listing_id = $1`, l.listingId)).toBe(1);
    await check(l.listingId, reading(95000)); await check(l.listingId, reading(95000, { stock: "out_of_stock" })); expect(await count(`select 1 from price_observations where listing_id = $1`, l.listingId)).toBe(3);
    await db.query(`update price_observations set observed_at = observed_at - interval '7 hours' where listing_id = $1`, [l.listingId]); await check(l.listingId, reading(95000, { stock: "out_of_stock" })); expect(await count(`select 1 from price_observations where listing_id = $1`, l.listingId)).toBe(4);
  });
  it("records a job once, even when nothing new was written", async () => {
    const l = await makeListing({ cents: null }); await check(l.listingId, reading(100000)); const j = await check(l.listingId, reading(100000)); await runJob(db, j, say(reading(97000)));
    expect((await one(`select current_cents from product_listings where id = $1`, l.listingId)).current_cents).toBe(100000);
  });
  it("still tells a customer whose new alert already holds", async () => {
    const u = await makeUser({ plan: "pro" }), l = await makeListing({ cents: null }), m = await watch(u.id, [l.listingId]); await check(l.listingId, reading(100000)); await rule(m, "price_below", { threshold_cents: 110000 });
    await check(l.listingId, reading(100000)); await check(l.listingId, reading(100000)); expect(await count(`select 1 from alerts where user_id = $1`, u.id)).toBe(1);
  });
  it("waits longer each time a store refuses, starting from that store's own setting", async () => {
    const l = await makeListing({ cents: null }), hours = async () => Math.round((await one(`select extract(epoch from blocked_until - now()) / 3600 as h from retailer_access_policies where retailer_id = $1`, l.retailerId)).h);
    await db.query(`update retailer_access_policies set cooldown_hours = 6, blocked_until = null where retailer_id = $1`, [l.retailerId]); await db.query(`update retailer_adapters set refusals = 0 where retailer_id = $1`, [l.retailerId]); const no = reading(null, { status: "blocked", reason: "access_denied" });
    for (const h of [6, 12]) { await check(l.listingId, no); expect(await hours()).toBe(h); await db.query(`update retailer_access_policies set blocked_until = null where retailer_id = $1`, [l.retailerId]); }
    await db.query(`update retailer_access_policies set cooldown_hours = 24 where retailer_id = $1`, [l.retailerId]); await db.query(`update retailer_adapters set refusals = 0 where retailer_id = $1`, [l.retailerId]);
  });
  it("says what kind of price was seen", async () => {
    const l = await makeListing({ cents: null }); await check(l.listingId, reading(100000)); await check(l.listingId, reading(90000, { originalCents: 100000 })); await check(l.listingId, reading(null));
    expect((await db.query(`select price_type from price_observations where listing_id = $1 order by observed_at`, [l.listingId])).rows.map((r) => r.price_type)).toEqual(["regular", "promotional", null]);
  });
  it("keeps a longer wait that the store publishes", async () => {
    const l = await makeListing({ cents: null }), j = await job(l.listingId); await runJob(db, j, async (q) => ({ ...(await say(reading(100000))(q)), insight: { crawlDelay: 45, structure: null, readiness: null, browserMs: 0, requests: 1, bytes: 1, shot: null, snapshot: null, proposal: null, test: null } as never }));
    const d = async () => (await one(`select min_delay_seconds as s from retailer_access_policies where retailer_id = $1`, l.retailerId)).s; expect(await d()).toBe(45); await db.query(`update retailer_access_policies set min_delay_seconds = 10 where retailer_id = $1`, [l.retailerId]);
  });
});

describe("tracking any link", () => {
  const track = async (u: { client: { rpc: (f: string, a: object) => PromiseLike<{ data: unknown; error: { message: string } | null }> } }, url: string, ex: Extractor, monitored: string | null = null) => {
    const { data, error } = await u.client.rpc("track_link", { p_url: url, p_variant: "", p_monitored: monitored }); if (error) throw new Error(error.message);
    const j = (await db.query(`update monitoring_jobs set status = 'running', attempts = 2 where preview_id = $1 returning *`, [data])).rows[0]; await runJob(db, j, ex); return one(`select * from url_previews where id = $1`, data);
  };
  const site = () => `shop${Math.random().toString(36).slice(2, 9)}.com`;
  const state = (m: string) => one(`select mp.name, l.current_cents, l.last_status, l.last_reason, r.name as store, l.next_check_at < now() + interval '61 minutes' as soon from monitored_products mp join monitored_listings ml on ml.monitored_product_id = mp.id join product_listings l on l.id = ml.listing_id join retailers r on r.id = l.retailer_id where mp.id = $1`, m);
  it("follows a page at a store nobody has added, with no second step", async () => {
    const u = await makeUser({ trial: true }), s = site(), v = await track(u, `https://www.${s}/p/hammer-drill?utm_source=x`, say(reading(24900))); expect(v.status).toBe("accepted"); expect(v.result.tracked).toBe(v.monitored_id);
    expect(await state(v.monitored_id)).toEqual({ name: "Makita DHP484T Drill", current_cents: 24900, last_status: "confirmed", last_reason: null, store: s, soon: true });
    const again = await track(u, `https://www.${s}/p/hammer-drill`, say(reading(24900))); expect(again.monitored_id).toBe(v.monitored_id); expect(await count(`select 1 from monitored_products where user_id = $1`, u.id)).toBe(1);
  });
  it("compares the page data with the browser on the first look", async () => {
    const asked: unknown[] = [], ex: Extractor = async (q) => { asked.push([q.order, q.compare]); return say(reading(24900))(q); }; const u = await makeUser({ trial: true }), v = await track(u, `https://${site()}/p/a`, ex);
    const l = (await one(`select listing_id from monitored_listings where monitored_product_id = $1`, v.monitored_id)).listing_id; await runJob(db, await job(l), ex); expect(asked).toEqual([[["page", "browser"], true], [["page", "browser"], true]]);
  });
  it("keeps a page it can't read yet, and says why", async () => {
    const u = await makeUser({ plan: "pro" });
    const none = await track(u, `https://${site()}/p/red-desk-lamp.html`, say(reading(null, { product: emptyIdentity() }))); expect(await state(none.monitored_id)).toMatchObject({ name: "Red desk lamp", current_cents: null, last_status: "extraction_failed", last_reason: "no_price", soon: true });
    const refused = await track(u, `https://${site()}/p/kettle`, say(reading(null, { product: emptyIdentity(), status: "blocked", reason: "challenge" }))); expect(await state(refused.monitored_id)).toMatchObject({ current_cents: null, last_status: "blocked", last_reason: "challenge", soon: false });
    expect(refused.result).toMatchObject({ reason: "challenge", tracked: refused.monitored_id });
  });
  it("shows a store that is switched off without visiting it", async () => {
    const u = await makeUser({ plan: "pro" }), l = await makeListing(); await db.query(`update retailer_access_policies set access = 'restricted' where retailer_id = $1`, [l.retailerId]);
    try {
      const d = (await one(`select domain from retailer_domains where retailer_id = $1`, l.retailerId)).domain; let visits = 0; const v = await track(u, `https://www.${d}/p/new-${Date.now()}`, async (q) => { visits++; return say(reading(1))(q); });
      expect(visits).toBe(0); expect(await state(v.monitored_id)).toMatchObject({ current_cents: null, last_status: "blocked", last_reason: "policy_restricted" });
    } finally { await db.query(`update retailer_access_policies set access = 'unreviewed' where retailer_id = $1`, [l.retailerId]); }
  });
  it("asks for an option, and doesn't follow a wrong link", async () => {
    const u = await makeUser({ plan: "pro" }); for (const why of ["variant_required", "not_found", "not_a_product_page"] as const) { const v = await track(u, `https://${site()}/p/x`, say(reading(null, { reason: why }))); expect(v).toMatchObject({ status: "failed", monitored_id: null }); expect(v.result.reason).toBe(why); }
    expect(await count(`select 1 from monitored_products where user_id = $1`, u.id)).toBe(0);
  });
  it("keeps to the plan, to its owner, and adds a second store to the same product", async () => {
    const u = await makeUser({ trial: true }), other = await makeUser({ trial: true }), first = await track(u, `https://${site()}/p/a`, say(reading(24900)));
    await track(u, `https://${site()}/p/a`, say(reading(25900)), first.monitored_id); expect(await count(`select 1 from monitored_listings where monitored_product_id = $1`, first.monitored_id)).toBe(2);
    await expect(track(other, `https://${site()}/p/a`, say(reading(1)), first.monitored_id)).rejects.toThrow("not_found"); await expect(track(other, "javascript:alert(1)", say(reading(1)))).rejects.toThrow("bad_url");
    for (let i = 0; i < 4; i++) await track(u, `https://${site()}/p/a`, say(reading(100 * (i + 5)))); await expect(track(u, `https://${site()}/p/a`, say(reading(1)))).rejects.toThrow("limit_products");
    expect((await (await makeUser()).client.rpc("track_link", { p_url: "https://a.com/b" })).error?.message).toBe("no_active_plan");
  });
});

describe("failures", () => {
  it("retries a timeout, then stops and records it", async () => {
    const l = await makeListing(); const j = await job(l.listingId, { max_attempts: 2 }); await runJob(db, j, say(reading(null, { reason: "timeout" })));
    expect(await one(`select status, run_at > now() + interval '10 seconds' as later from monitoring_jobs where id = $1`, j.id)).toEqual({ status: "queued", later: true }); expect(await count(`select 1 from price_observations where listing_id = $1`, l.listingId)).toBe(0);
    await db.query(`update monitoring_jobs set status = 'running', attempts = 2 where id = $1`, [j.id]); await runJob(db, { ...j, attempts: 2 }, say(reading(null, { reason: "timeout" })));
    expect((await one(`select status from monitoring_jobs where id = $1`, j.id)).status).toBe("dead"); expect((await one(`select current_cents from product_listings where id = $1`, l.listingId)).current_cents).toBe(100000);
  });
  it("pauses the whole retailer after a refusal", async () => {
    const l = await makeListing({ retailer: "Harvey Norman" }); await check(l.listingId, reading(null, { status: "blocked", reason: "challenge" }));
    expect((await one(`select blocked_until > now() + interval '23 hours' as ok from retailer_access_policies where retailer_id = $1`, l.retailerId)).ok).toBe(true);
    expect((await one(`select last_status from product_listings where id = $1`, l.listingId)).last_status).toBe("blocked");
  });
  it("does not visit a retailer that was switched off", async () => {
    const l = await makeListing({ retailer: "Appliances Online" }); await db.query(`update retailer_access_policies set access = 'disabled' where retailer_id = $1`, [l.retailerId]);
    let visits = 0; const j = await job(l.listingId); await runJob(db, j, async (q) => { visits++; return say(reading(1))(q); }); await db.query(`update retailer_access_policies set access = 'unreviewed' where retailer_id = $1`, [l.retailerId]);
    expect(visits).toBe(0); expect((await one(`select status from monitoring_jobs where id = $1`, j.id)).status).toBe("cancelled");
  });
});

describe("alerts", () => {
  it("sends one alert each way, on the chosen channels, without repeats", async () => {
    const u = await makeUser({ plan: "pro" }), l = await makeListing({ cents: null }); const m = await watch(u.id, [l.listingId]); await check(l.listingId, reading(100000));
    await rule(m, "price_below", { threshold_cents: 90000 }); await rule(m, "price_above", { threshold_cents: 110000 });
    for (const c of [89000, 89000, 88000, 115000, 116000]) await check(l.listingId, reading(c));
    expect((await db.query(`select rule_type, price_cents, previous_cents from alerts where user_id = $1 order by created_at`, [u.id])).rows).toEqual([{ rule_type: "price_below", price_cents: 89000, previous_cents: 100000 }, { rule_type: "price_above", price_cents: 115000, previous_cents: 88000 }]);
    expect(await count(`select 1 from notification_deliveries where user_id = $1 and channel = 'email'`, u.id)).toBe(2); expect(await count(`select 1 from notification_events where user_id = $1`, u.id)).toBe(2);
  });
  it("shares one check between customers and respects each one's plan", async () => {
    const l = await makeListing({ cents: null }); const users = await Promise.all([makeUser({ plan: "pro" }), makeUser({ trial: true }), makeUser({ trial: true })]);
    await check(l.listingId, reading(100000)); for (const u of users) await rule(await watch(u.id, [l.listingId]), "price_below", { threshold_cents: 95000 });
    await db.query(`update trial_records set ends_at = now() - interval '1 second' where user_id = $1`, [users[2]!.id]); await check(l.listingId, reading(90000));
    expect(await Promise.all(users.map((u) => count(`select 1 from alerts where user_id = $1`, u.id)))).toEqual([1, 1, 0]); expect(await count(`select 1 from price_observations where listing_id = $1`, l.listingId)).toBe(2);
  });
  it("enforces SMS consent, allowance and quiet hours", async () => {
    const u = await makeUser({ plan: "pro" }); const l = await makeListing({ cents: null }); const m = await watch(u.id, [l.listingId]); await check(l.listingId, reading(100000)); await rule(m, "drop_pct", { threshold_pct: 1, channels: ["sms"] });
    const sms = async () => (await db.query(`select status, next_attempt_at > now() + interval '1 minute' as later from notification_deliveries where user_id = $1 and channel = 'sms' order by created_at`, [u.id])).rows;
    await check(l.listingId, reading(95000)); expect(await sms()).toEqual([]);
    await db.query(`update profiles set phone_e164 = $2, phone_verified_at = now() where id = $1`, [u.id, `+614${String(Date.now()).slice(-8)}`]); await db.query(`update notification_preferences set sms_alerts = true where user_id = $1`, [u.id]);
    await check(l.listingId, reading(90000)); expect(await sms()).toEqual([{ status: "pending", later: false }]);
    await db.query(`update subscription_plans set sms_per_month = 1 where code = 'pro'`); await check(l.listingId, reading(85000)); await db.query(`update subscription_plans set sms_per_month = 30 where code = 'pro'`); expect((await sms())[1]!.status).toBe("suppressed");
    await db.query(`update notification_preferences set quiet_start = '00:00', quiet_end = '23:59' where user_id = $1`, [u.id]); await check(l.listingId, reading(80000)); expect((await sms())[2]!).toMatchObject({ status: "pending", later: true });
  });
  it("works out quiet hours across midnight", () => {
    const at = (iso: string) => quietUntil(new Date(iso), "Australia/Sydney", "22:00:00", "07:00:00");
    expect(at("2027-01-10T12:30:00Z")?.toISOString()).toBe("2027-01-10T20:00:00.000Z"); expect(at("2027-01-10T02:00:00Z")).toBeNull();
  });
});

describe("database certificate", () => {
  it("checks Supabase against its own root and never skips the check", () => {
    const ca = databaseSsl("postgresql://u:p@aws-0-ap-southeast-2.pooler.supabase.com:5432/postgres", {})!.ca!;
    expect(new X509Certificate(ca).subject).toContain("Supabase Root 2021 CA");
    expect(databaseSsl("postgresql://u:p@evil-supabase.com.example/db", {})).toEqual({ rejectUnauthorized: true });
    expect(databaseSsl("postgresql://u:p@db.example.com/db", { DATABASE_CA: "x" })).toEqual({ ca: "x" }); expect(databaseSsl("postgresql://u:p@127.0.0.1:54322/db", {})).toBeUndefined();
    expect(() => databaseSsl("postgresql://u:sec/ret@host:5432/db", {})).toThrow(/^DATABASE_URL is not a valid address/);
  });
});

describe("previews and matching", () => {
  const preview = async (userId: string, url: string, ex: Extractor) => { const p = await one(`insert into url_previews (user_id, url) values ($1, $2) returning id`, userId, url); const j = (await db.query(`insert into monitoring_jobs (kind, preview_id, status, attempts, max_attempts) values ('preview', $1, 'running', 1, 1) returning *`, [p.id])).rows[0]; await runJob(db, j, ex); return one(`select * from url_previews where id = $1`, p.id); };
  it("links the same model across retailers and keeps variants apart", async () => {
    const u = await makeUser({ plan: "pro" }), tag = Date.now().toString().slice(-6); const id = (name: string) => ({ ...emptyIdentity(), name, brand: "Acme", model: `KX${tag}` });
    const a = await preview(u.id, `https://www.thegoodguys.com.au/k${tag}?utm_source=x#top`, say(reading(20000, { product: id(`Acme KX${tag} Kettle Black`) }))); expect(a).toMatchObject({ status: "ready" });
    const b = await preview(u.id, `https://www.binglee.com.au/products/k${tag}`, say(reading(21000, { product: id(`Acme Kettle KX${tag} (Black)`) }))); const c = await preview(u.id, `https://www.harveynorman.com.au/k${tag}`, say(reading(20000, { product: id(`Acme KX${tag} Kettle White`) })));
    const pid = async (v: { listing_id: string }) => (await one(`select product_id, url from product_listings where id = $1`, v.listing_id)); const [pa, pb, pc] = [await pid(a), await pid(b), await pid(c)];
    expect(pa.url).toBe(`https://www.thegoodguys.com.au/k${tag}`); expect(pb.product_id).toBe(pa.product_id); expect(pc.product_id).not.toBe(pa.product_id); expect(b.result.other_retailers).toBe(1);
    const m = (await u.client.rpc("confirm_preview", { p_preview: a.id, p_name: "Kettle", p_interval: 1440 })).data as string; expect((await u.client.rpc("confirm_preview", { p_preview: b.id, p_name: "", p_interval: 1440, p_monitored: m })).error).toBeNull();
    expect(await count(`select 1 from monitored_listings where monitored_product_id = $1`, m)).toBe(2);
    let visits = 0; const again = await preview((await makeUser({ trial: true })).id, `https://www.thegoodguys.com.au/k${tag}/`, async (q) => { visits++; return say(reading(1))(q); }); expect(again).toMatchObject({ status: "ready", listing_id: a.listing_id }); expect(visits).toBe(0);
  });
  it("never visits a store that is held back by its own rules", async () => {
    let visits = 0; const p = await preview((await makeUser({ trial: true })).id, "https://www.jbhifi.com.au/products/held", async (q) => { visits++; return say(reading(1))(q); });
    expect(p).toMatchObject({ status: "failed", result: { reason: "policy_restricted", retailer: "JB Hi-Fi" } }); expect(visits).toBe(0);
  });
  it("explains a failure and creates nothing", async () => {
    const u = await makeUser({ trial: true }); const p = await preview(u.id, "https://www.newshop-example.com.au/x", say(reading(null, { status: "blocked", reason: "robots_disallowed" })));
    expect(p).toMatchObject({ status: "failed", listing_id: null, result: { reason: "robots_disallowed" } }); expect(await count(`select 1 from retailer_domains where domain = 'newshop-example.com.au'`)).toBe(0);
  });
});

describe("sending", () => {
  const queue = async (tpl = "price_alert") => { const u = await makeUser({ plan: "pro" }); const d = await one(`insert into notification_deliveries (user_id, channel, template, data) values ($1, 'email', $2, $3) returning id`, u.id, tpl, JSON.stringify({ item: "<b>Drill</b>", retailer: "JB Hi-Fi", type: "price_below", price_cents: 89900, previous_cents: 99900, threshold_cents: 90000, observed_at: "2027-01-10T02:00:00Z", monitored_product_id: "m" })); return { u, id: d.id }; };
  const state = (id: string) => one(`select status, attempts, provider_message_id from notification_deliveries where id = $1`, id);
  beforeEach(async () => { await db.query(`update notification_deliveries set status = 'suppressed' where status in ('pending', 'sending')`); });
  it("sends each message once when several workers run", async () => {
    const { id, u } = await queue(); const sent: Message[] = []; const email = { name: "test", send: async (m: Message) => { sent.push(m); return "id1"; } };
    await Promise.all([1, 2, 3, 4].map(() => dispatch(db, { email, sms: null, appUrl: "https://app" }))); expect(sent).toHaveLength(1); expect(sent[0]!.to).toBe(u.email); expect(sent[0]!.idempotencyKey).toBe(id); expect(await state(id)).toMatchObject({ status: "sent", provider_message_id: "id1" });
  });
  it("retries a temporary error but not a permanent one", async () => {
    const a = await queue(); await dispatch(db, { email: { name: "t", send: async () => { throw new SendError("busy", false); } }, sms: null, appUrl: "" }); expect(await state(a.id)).toMatchObject({ status: "pending", attempts: 1 });
    await db.query(`update notification_deliveries set next_attempt_at = now() + interval '1 day' where id = $1`, [a.id]); const b = await queue(); await dispatch(db, { email: { name: "t", send: async () => { throw new SendError("bad", true); } }, sms: null, appUrl: "" }); expect((await state(b.id)).status).toBe("failed");
  });
  it("leaves messages waiting when no provider is set up", async () => { const a = await queue(); expect(await dispatch(db, { email: null, sms: null, appUrl: "" })).toBe(0); expect((await state(a.id)).status).toBe("pending"); });
  it("escapes names and states prices exactly", () => { const e = toEmail("price_alert", { item: "<b>Drill</b>", retailer: "JB", type: "price_below", price_cents: 89900, previous_cents: 99900, threshold_cents: 90000, observed_at: "2027-01-10T02:00:00Z", monitored_product_id: "m" }, "https://app"); expect(e.html).not.toContain("<b>"); expect(e.text).toContain("$899.00 at JB, down 10% from $999.00"); expect(e.text).toContain("Your target: $900.00"); });
  it("does not resend an SMS with an unknown outcome", async () => {
    const u = await makeUser(); const d = await one(`insert into notification_deliveries (user_id, channel, template, status, next_attempt_at) values ($1, 'sms', 'price_alert', 'sending', now() - interval '1 minute') returning id`, u.id); let n = 0; await dispatch(db, { email: null, sms: { name: "t", send: async () => { n++; return ""; } }, appUrl: "" }); expect(n).toBe(0); expect((await state(d.id)).status).toBe("failed");
  });
  it("puts a way out in every alert, and never cuts it off", () => {
    const d = { item: "A very long product name ".repeat(30), retailer: "JB", type: "price_below", price_cents: 89900, previous_cents: 99900, threshold_cents: 90000, observed_at: "2027-01-10T02:00:00Z", monitored_product_id: "m" }, from = { business: "Example Pty Ltd", contact: "help@example.test" };
    const e = toEmail("price_alert", d, "https://app", "tok", from); expect(e.headers?.["List-Unsubscribe"]).toBe("<https://app/api/unsubscribe?t=tok&k=email_alerts>"); expect(e.text).toContain("https://app/unsubscribe?t=tok&k=email_alerts"); expect(e.text).toContain("Example Pty Ltd, help@example.test");
    expect(toEmail("trial_ending", { ends_at: "2027-01-10T02:00:00Z" }, "https://app", "tok", from).headers?.["List-Unsubscribe"]).toContain("email_reminders");
    expect(toSms("price_alert", d, "https://app", "tok", true, from)).toMatch(/https:\/\/app\/products\/m Example Pty Ltd\. Reply STOP to opt out$/); expect(toSms("price_alert", d, "https://app", "tok", false, from)).toContain("https://app/unsubscribe?t=tok&k=sms_alerts");
  });
  it("respects the reminder switch and wipes a failed phone code", async () => {
    const u = await makeUser(); await db.query(`update notification_preferences set email_reminders = false where user_id = $1`, [u.id]); const a = await one(`insert into notification_deliveries (user_id, channel, template, data) values ($1, 'email', 'trial_ending', '{"ends_at":"2027-01-10T02:00:00Z"}') returning id`, u.id); const b = await one(`insert into notification_deliveries (user_id, channel, template, data) values ($1, 'sms', 'phone_code', '{"to":"+61412345678","code":"123456"}') returning id`, u.id);
    await dispatch(db, { email: { name: "t", send: async () => "x" }, sms: { name: "t", send: async () => { throw new SendError("bad number", true); } }, appUrl: "" });
    expect((await state(a.id)).status).toBe("unsubscribed"); expect((await one(`select status, data from notification_deliveries where id = $1`, b.id))).toEqual({ status: "failed", data: {} });
  });
});
