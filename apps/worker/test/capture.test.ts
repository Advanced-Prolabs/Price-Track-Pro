import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, makeAdmin, makeListing, makeUser, watch } from "../../../tests/db/helpers";
import { madePage, type Made } from "../../../tests/capture/page";
import { runCapture } from "../src/capture";
import { runJob, type Job } from "../src/jobs";
import { fromProvider, type Downloader } from "../src/sources";

const STORE = "The Good Guys"; let store = "";
const one = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows[0], all = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows;
type User = Awaited<ReturnType<typeof makeUser>>;
const agree = (u: User, yes = true) => u.client.rpc("set_consent", { p_purpose: "assisted_capture", p_granted: yes, p_wording: "I agree to send pages that I capture." }).then((r) => { if (r.error) throw r.error; });
const customer = async () => { const u = await makeUser({ plan: "pro" }); await agree(u); return u; };
const send = async (u: User, o: Made = {}, more: object = {}) => { const page = madePage(o), { data, error } = await u.client.rpc("capture_submit", { p_url: page.url, p_variant: "", p_page: page, p_extension: "1.0.0", p_name: "From the address", ...more }); if (error) throw new Error(error.message); return data as { capture: string; listing: string; monitored: string }; };
const capture = async (u: User, o: Made = {}) => { const c = await send(u, o); while (await runCapture(db)); return { ...c, row: await one(`select status, reason, result, kind from captures where id = $1`, c.capture), listingRow: await one(`select * from product_listings where id = $1`, c.listing) }; };
let n = 100; const sku = () => String(Date.now()).slice(-7) + n++;

beforeEach(async () => {
  store = (await one(`select id from retailers where name = $1`, STORE)).id;
  await db.query(`delete from captures; delete from capture_endpoints; delete from capture_profiles; delete from monitoring_jobs`); await db.query(`delete from data_sources where retailer_id = $1`, [store]);
  await db.query(`update retailer_access_policies set access = 'restricted', assisted = true, blocked_until = null where retailer_id = $1`, [store]);
});
afterAll(async () => { await db.query(`update retailer_access_policies set access = 'unreviewed' where retailer_id = $1`, [store]); await db.query(`delete from data_sources where retailer_id = $1`, [store]); await db.end(); });

describe("a price that a customer captured", () => {
  it("is recorded for that customer, with how and when, and is never scheduled", async () => {
    const u = await customer(), s = sku(), c = await capture(u, { sku: s });
    expect(c.row).toMatchObject({ status: "recorded", kind: "register", result: { cents: 79900, status: "confirmed" } });
    expect(c.listingRow).toMatchObject({ current_cents: 79900, owner_id: u.id, next_check_at: null, last_status: "confirmed" }); expect(c.listingRow.variant_key).toBe(`~${u.id}~`);
    expect(await one(`select channel, status, provenance from price_observations where listing_id = $1`, c.listing)).toEqual({ channel: "assisted", status: "confirmed", provenance: { capture: c.capture } });
    expect((await one(`select name from monitored_products where id = $1`, c.monitored)).name).toContain("Makita");
    await db.query(`select private.enqueue_due_checks(500)`); expect(await all(`select 1 from monitoring_jobs where listing_id = $1`, c.listing)).toHaveLength(0);
    // The same price sent again is another reading, so the date of the price is always true.
    await capture(u, { sku: s }); expect(await all(`select 1 from price_observations where listing_id = $1`, c.listing)).toHaveLength(2);
  });
  it("updates history and raises alerts at the next capture", async () => {
    const u = await customer(), s = sku(), a = await capture(u, { sku: s }); await u.client.from("monitoring_rules").insert({ monitored_product_id: a.monitored, type: "price_below", threshold_cents: 75000 });
    const b = await capture(u, { sku: s, cents: 74900 }); expect(b).toMatchObject({ listing: a.listing, monitored: a.monitored, row: { kind: "refresh", status: "recorded", result: { alerts: 1 } }, listingRow: { previous_cents: 79900, current_cents: 74900 } });
    expect(await all(`select price_cents from alerts where user_id = $1`, u.id)).toEqual([{ price_cents: 74900 }]);
    const { data } = await u.client.rpc("captured_history", { p_monitored: a.monitored }); expect(data).toEqual([expect.objectContaining({ min_cents: 74900, max_cents: 79900, close_cents: 74900 })]);
  });
  it("stays out of every other account and every shared list", async () => {
    const u = await customer(), other = await customer(), s = sku(), name = `Zephyr ZK${s} Kettle`, c = await capture(u, { sku: s, name, cents: 12300 });
    for (const [t, q] of [["product_listings", "id"], ["captures", "listing_id"], ["price_observations", "listing_id"]] as const) { expect((await other.client.from(t).select("id").eq(q, c.listing)).data, t).toEqual([]); }
    expect((await u.client.from("product_listings").select("id,current_cents").eq("id", c.listing)).data).toEqual([{ id: c.listing, current_cents: 12300 }]);
    expect((await other.client.rpc("search_products", { q: name })).data ?? []).toEqual([]); expect(await all(`select 1 from products where name = $1`, name)).toHaveLength(0);
    await expect(watch(other.id, [c.listing])).rejects.toThrow("not_found");
    const d = await capture(other, { sku: s, name, cents: 45600 }); expect(d.listing).not.toBe(c.listing); expect(d.listingRow.current_cents).toBe(45600); expect((await one(`select current_cents from product_listings where id = $1`, c.listing)).current_cents).toBe(12300);
  });
  it("is never opened by our own browser or changed by hand, even where we may visit the store", async () => {
    const u = await customer(), c = await capture(u, { sku: sku() }), boss = await makeAdmin("super_admin"); await db.query(`update retailer_access_policies set access = 'unreviewed' where retailer_id = $1`, [store]);
    for (const [fn, args] of [["admin_start_diagnosis", { p_url: c.listingRow.url, p_visible: null }], ["admin_open_browser", { p_retailer: store, p_url: c.listingRow.url, p_task: null }], ["admin_record_price", { p_cents: 100, p_stock: null }]] as const) expect((await boss.client.rpc(fn, { ...args, p_listing: c.listing, p_reason: "look closer" })).error?.message, fn).toBe("not_found");
    expect(await all(`select 1 from monitoring_jobs`)).toHaveLength(0);
  });
  it("finds the shared product, and takes over a page that automatic checks can't open", async () => {
    const u = await customer(), s = sku(), page = madePage({ sku: s, name: `Makita DHP${s}T Drill` }), shared = await makeListing({ url: page.url, name: `Makita DHP${s}T Drill`, cents: 90000, retailer: STORE }); await db.query(`insert into product_identifiers values ('gtin', '09312432029001', $1) on conflict do nothing`, [shared.productId]);
    const m = await watch(u.id, [shared.listingId], shared.productId); await u.client.from("monitoring_rules").insert({ monitored_product_id: m, type: "price_below", scope: "listing", listing_id: shared.listingId, threshold_cents: 100 });
    const c = await capture(u, { sku: s, name: `Makita DHP${s}T Drill` }); expect(c.monitored).toBe(m); expect(await all(`select listing_id from monitored_listings where monitored_product_id = $1`, m)).toEqual([{ listing_id: c.listing }]); expect((await one(`select listing_id from monitoring_rules where monitored_product_id = $1`, m)).listing_id).toBe(c.listing);
    expect((await one(`select current_cents from product_listings where id = $1`, shared.listingId)).current_cents).toBe(90000);
  });
  it("asks the customer when the page alone doesn't prove the price", async () => {
    const u = await customer(), s = sku(), c = await capture(u, { sku: s, structured: false }); expect(c.row).toMatchObject({ status: "review", result: { cents: 79900, status: "probable" } }); expect(c.listingRow.current_cents).toBeNull();
    const yes = (id: string, cents: number, who = u) => who.client.rpc("capture_confirm", { p_capture: id, p_cents: cents }).then((r) => r.error?.message);
    expect(await yes(c.capture, 79900, await customer())).toBe("not_found"); expect(await yes(c.capture, 79900)).toBeUndefined(); while (await runCapture(db));
    expect(await one(`select status from captures where id = $1`, c.capture)).toEqual({ status: "recorded" }); expect((await one(`select current_cents from product_listings where id = $1`, c.listing)).current_cents).toBe(79900); expect(await yes(c.capture, 79900)).toBe("capture_over");
    // An amount that isn't on the page can't be typed in.
    const d = await capture(u, { sku: sku(), structured: false }); await yes(d.capture, 100); while (await runCapture(db)); expect((await one(`select status, agreed_cents from captures where id = $1`, d.capture)).status).toBe("review"); expect((await one(`select current_cents from product_listings where id = $1`, d.listing)).current_cents).toBeNull();
  });
  it("holds a price that changed unusually until it is confirmed", async () => {
    const u = await customer(), s = sku(), a = await capture(u, { sku: s }), b = await capture(u, { sku: s, cents: 39900 }); expect(b.row).toMatchObject({ status: "review", reason: "unusual_change" }); expect(b.listingRow.current_cents).toBe(79900);
    await u.client.rpc("capture_confirm", { p_capture: b.capture, p_cents: 39900 }); while (await runCapture(db)); expect((await one(`select current_cents from product_listings where id = $1`, a.listing)).current_cents).toBe(39900);
  });
  it("says so when a page has no product", async () => {
    const u = await customer(), c = await send(u, {}, { p_url: "https://www.thegoodguys.com.au/about-us", p_page: { url: "https://www.thegoodguys.com.au/about-us", html: "<html><body><p>About us</p></body></html>", rendered: [], network: [] } }); while (await runCapture(db));
    expect(await one(`select status, reason from captures where id = $1`, c.capture)).toEqual({ status: "failed", reason: "not_a_product_page" });
  });
});

describe("what may be sent", () => {
  it("needs an agreement, a plan, a known store that needs it, and a sensible size", async () => {
    const fails = async (u: User, o: Made = {}, more: object = {}) => send(u, o, more).then(() => "sent", (e: Error) => e.message);
    const u = await makeUser({ plan: "pro" }); expect(await fails(u)).toBe("capture_consent"); await agree(u);
    expect(await fails(u, { url: "https://unknown-store.example/p" })).toBe("store_unknown"); expect(await fails(u, {}, { p_page: { html: 5 } })).toBe("bad_capture"); expect(await fails(u, { body: "x".repeat(4_100_000) })).toBe("bad_capture");
    await db.query(`update retailer_access_policies set assisted = false where retailer_id = $1`, [store]); expect(await fails(u)).toBe("capture_off");
    await db.query(`update retailer_access_policies set assisted = true, access = 'unreviewed' where retailer_id = $1`, [store]); await db.query(`delete from adapter_health_daily where retailer_id = $1`, [store]); expect(await fails(u)).toBe("automatic_available");
    const poor = await makeUser(); await agree(poor); expect(await fails(poor)).toBe("no_active_plan");
  });
  it("is removed when the customer takes the agreement back, and with the account", async () => {
    const u = await customer(), s = sku(), a = await capture(u, { sku: s }), b = await send(u, { sku: sku() }); await agree(u, false);
    expect(await all(`select status, page from captures where user_id = $1 order by created_at`, u.id)).toEqual([{ status: "recorded", page: null }, { status: "cancelled", page: null }]); expect(await runCapture(db)).toBe(false); expect(b.capture).toBeTruthy();
    expect((await one(`select current_cents from product_listings where id = $1`, a.listing)).current_cents).toBe(79900);
    const { data } = await u.client.rpc("export_my_data"); expect((data as { captured_prices: unknown[] }).captured_prices).toHaveLength(1);
    await db.query(`delete from auth.users where id = $1`, [u.id]); expect(await all(`select 1 from product_listings where id = $1`, a.listing)).toHaveLength(0); expect(await all(`select 1 from price_observations where listing_id = $1`, a.listing)).toHaveLength(0);
  });
  it("keeps page copies only for the days that are set", async () => {
    const u = await customer(), c = await capture(u, { sku: sku() }); await db.query(`update captures set created_at = now() - interval '8 days' where id = $1`, [c.capture]); await db.query(`select private.browser_maintenance()`);
    expect((await one(`select page from captures where id = $1`, c.capture)).page).toBeNull(); expect((await one(`select current_cents from product_listings where id = $1`, c.listing)).current_cents).toBe(79900);
  });
});

describe("a price recorded when the customer opens the page", () => {
  const visit = (u: User, p: ReturnType<typeof madePage>) => u.client.rpc("capture_visited", { p_url: p.url, p_variant: "", p_page: p, p_extension: "1.1.0" }).then((r) => r.error?.message), allow = (u: User, yes = true) => u.client.rpc("set_consent", { p_purpose: "capture_on_visit", p_granted: yes, p_wording: "When I open a page" }), mine = async (u: User) => (await u.client.rpc("capture_products")).data as { on_visit: boolean; due: number; products: { url: string; variant: string }[] };
  const older = (id: string) => db.query(`with c as (update captures set created_at = now() - interval '7 hours' where listing_id = $1) update product_listings set last_confirmed_at = now() - interval '7 hours' where id = $1`, [id]);
  it("needs its own agreement, a product they captured before, and six hours in between", async () => {
    const u = await customer(), other = await customer(), s = sku(), a = await capture(u, { sku: s }), page = madePage({ sku: s, cents: 78900 }); await older(a.listing);
    expect(await visit(u, page)).toBe("capture_consent"); expect(await mine(u)).toEqual({ on_visit: false, due: 0, products: [] }); await allow(u); await allow(other);
    expect((await mine(u)).products).toEqual([expect.objectContaining({ url: page.url, variant: "" })]); expect((await mine(other)).products).toEqual([]); expect(await visit(other, page)).toBe("not_found"); expect(await visit(u, madePage({ sku: sku() }))).toBe("not_found");
    expect(await visit(u, page)).toBeUndefined(); while (await runCapture(db)); expect(await one(`select on_visit, status, kind from captures where listing_id = $1 order by created_at desc limit 1`, a.listing)).toEqual({ on_visit: true, status: "recorded", kind: "refresh" }); expect((await one(`select current_cents, next_check_at from product_listings where id = $1`, a.listing))).toEqual({ current_cents: 78900, next_check_at: null });
    expect(await visit(u, page)).toBe("too_soon"); await older(a.listing); await allow(u, false); expect(await visit(u, page)).toBe("capture_consent"); await allow(u); await agree(u, false); expect(await visit(u, page)).toBe("capture_consent"); expect((await mine(u)).on_visit).toBe(false);
  });
  it("counts the prices that wait for a capture, as the refresh page does", async () => {
    const u = await customer(), a = await capture(u, { sku: sku() }); expect((await mine(u)).due).toBe(0); await db.query(`update product_listings set last_confirmed_at = now() - interval '73 hours' where id = $1`, [a.listing]); expect((await mine(u)).due).toBe(1);
    const l = await makeListing({ retailer: STORE, name: "Refused before", url: `https://www.thegoodguys.com.au/refused-${sku()}` }); await db.query(`update product_listings set last_status = 'blocked', last_checked_at = now() where id = $1`, [l.listingId]); await watch(u.id, [l.listingId]); expect((await mine(u)).due).toBe(2);
    await db.query(`update retailer_access_policies set assisted = false where retailer_id = $1`, [store]); expect((await mine(u)).due).toBe(1);
  });
});

describe("states that customers see", () => {
  const state = async (u: User, l: string) => (await u.client.from("product_listings").select("monitoring_state").eq("id", l).single()).data!.monitoring_state;
  it("never says that a captured product is being monitored", async () => {
    const u = await customer(), page = madePage({ sku: sku() }), m = (await u.client.rpc("assisted_start", { p_url: page.url, p_name: "Drill" })).data as string, l = (await one(`select listing_id from monitored_listings where monitored_product_id = $1`, m)).listing_id as string;
    expect(await state(u, l)).toBe("capture"); const c = await capture(u, { url: page.url, sku: page.url.slice(-10) }); expect(c.listing).toBe(l); expect(await state(u, l)).toBe("assisted");
    await db.query(`update product_listings set last_confirmed_at = now() - interval '73 hours' where id = $1`, [l]); expect(await state(u, l)).toBe("refresh"); expect(await all(`select 1 from captures where listing_id = $1`, l)).toHaveLength(1);
  });
});

describe("what everyone shares about a store", () => {
  it("proves reading rules on several products before they help, and holds no price", async () => {
    const u = await customer(); await capture(u, { sku: sku() }); const first = await one(`select * from capture_profiles where retailer_id = $1`, store); expect(first).toMatchObject({ revision: 1, status: "learning" }); expect(first.config.selectors.length + first.config.dataPaths.length).toBeGreaterThan(0);
    await capture(u, { sku: sku(), cents: 5500 }); expect((await one(`select status from capture_profiles where retailer_id = $1`, store)).status).toBe("learning"); await capture(await customer(), { sku: sku(), cents: 6600 }); expect((await one(`select status from capture_profiles where retailer_id = $1`, store)).status).toBe("validated");
    const shared = JSON.stringify([await all(`select * from capture_profiles`), await all(`select * from capture_endpoints`), await all(`select * from capture_endpoint_pages`)]); expect(shared).not.toMatch(/Makita|\b799(00)?\b|Samira|made-up-drill/); expect(shared).not.toContain(u.id);
  });
  it("tells administrators when pages stop fitting the rules or the data moves", async () => {
    const u = await customer(); for (let i = 0; i < 3; i++) await capture(u, { sku: sku() }); await makeAdmin("operations").catch(() => null);
    // The class name and the data field both change, as after a redesign.
    for (let i = 0; i < 2; i++) { const p = madePage({ sku: sku(), key: "nowPrice" }); p.html = p.html.replace('class="product-price"', 'class="amount-new"'); await u.client.rpc("capture_submit", { p_url: p.url, p_variant: "", p_page: p, p_extension: "1", p_name: null }); while (await runCapture(db)); }
    expect((await one(`select needs_review from capture_profiles where retailer_id = $1 and status = 'validated'`, store))?.needs_review).toBe(true); expect(await one(`select needs_review, earlier_schema is not null as earlier from capture_endpoints where retailer_id = $1`, store)).toEqual({ needs_review: true, earlier: true });
  });
  it("classes each request, and lets only an approved one be used for automatic checks", async () => {
    const u = await customer(), cls = async () => (await one(`select private.eligibility(e) as v from capture_endpoints e where retailer_id = $1 and path = '/v2/prices/{sku}'`, store)).v; const access = (a: string) => db.query(`update retailer_access_policies set access = $2 where retailer_id = $1`, [store, a]);
    const s = sku(), a = await capture(u, { sku: s }); expect(await cls()).toBe("PROHIBITED_OR_RESTRICTED"); await access("unreviewed"); expect(await cls()).toBe("INSUFFICIENT_EVIDENCE"); await access("restricted"); await capture(u, { sku: sku() }); await access("unreviewed"); expect(await cls()).toBe("PERMISSION_REQUIRED"); await access("restricted");
    const e = await one(`select * from capture_endpoints where retailer_id = $1`, store), boss = await makeAdmin("super_admin"), decide = (o: object = {}) => boss.client.rpc("admin_capture_endpoint", { p_id: e.id, p_decision: "APPROVED_REUSABLE", p_basis: "Written permission from the store, 1 December 2026", p_terms_url: null, p_template: e.template, p_mapping: { price: "data.sellPrice", id: "data.sku", unit: "dollars" }, p_daily: 5, p_reason: "The store agreed", ...o }).then((r) => r.error?.message);
    expect(await decide({ p_basis: "ok" })).toBe("basis_required"); expect(await decide({ p_template: "https://evil.example/{sku}" })).toBe("bad_template"); expect(await decide({ p_mapping: {} })).toBe("bad_mapping"); expect(await decide()).toBeUndefined(); expect(await cls()).toBe("APPROVED_REUSABLE");
    // The ordinary checker now has a source for this store, without opening its pages.
    const asked: string[] = [], download = (status: number, price: number): Downloader => async (q) => { asked.push(q.url); return { status, body: JSON.stringify({ data: { sku: s, sellPrice: price } }) }; };
    const m = (await u.client.rpc("assisted_to_automatic", { p_listing: a.listing })).data as string; expect(m).toBe(a.monitored); const l = await one(`select l.* from product_listings l join monitored_listings ml on ml.listing_id = l.id where ml.monitored_product_id = $1`, m); expect(l).toMatchObject({ owner_id: null, identity: { sku: s }, current_cents: null });
    const j = (await db.query(`insert into monitoring_jobs (kind, listing_id, status, attempts, max_attempts) values ('monitor', $1, 'running', 4, 4) returning *`, [l.id])).rows[0] as Job;
    await runJob(db, j, async () => { throw new Error("the store must not be visited"); }, undefined, undefined, download(200, 749)); expect(asked).toEqual([`https://api.thegoodguys.com.au/v2/prices/${s}?currency=AUD`]);
    expect(await one(`select current_cents, last_status from product_listings where id = $1`, l.id)).toEqual({ current_cents: 74900, last_status: "confirmed" }); expect((await one(`select channel from price_observations where listing_id = $1`, l.id)).channel).toBe("provider"); expect(l.next_check_at).not.toBeNull();
    // A refusal ends it at once.
    await fromProvider(db, store, { id: l.id, url: l.url, variantKey: "", currentCents: 74900, identity: { sku: s } }, download(403, 0)); expect((await one(`select enabled from data_sources where retailer_id = $1`, store)).enabled).toBe(false); expect(await cls()).toBe("PERMISSION_REQUIRED");
  });
  it("can't approve a request that needs a customer's own session", async () => {
    const u = await customer(), s = sku(), p = madePage({ sku: s }); Object.assign(p.network[0]!, { signedIn: true }); await u.client.rpc("capture_submit", { p_url: p.url, p_variant: "", p_page: p, p_extension: "1", p_name: null }); while (await runCapture(db));
    const e = await one(`select id, private.eligibility(e) as v from capture_endpoints e where retailer_id = $1`, store); expect(e.v).toBe("CUSTOMER_SESSION_DEPENDENT"); expect((await one(`select private.capture_status($1) as v`, store)).v).toBe("SESSION_DEPENDENT");
    const boss = await makeAdmin("super_admin"), { error } = await boss.client.rpc("admin_capture_endpoint", { p_id: e.id, p_decision: "APPROVED_REUSABLE", p_basis: "Written permission from the store", p_terms_url: null, p_template: "https://api.thegoodguys.com.au/{sku}", p_mapping: { price: "a", unit: "cents" }, p_daily: 5, p_reason: "try" }); expect(error?.message).toBe("session_dependent");
  });
});

it("stops trying after three failures inside the tracker", async () => {
  const u = await customer(), c = await send(u, { sku: sku() }); await db.query(`update captures set status = 'processing', attempts = 3, locked_until = now() - interval '1 minute' where id = $1`, [c.capture]); expect(await runCapture(db)).toBe(false);
  await db.query(`select private.browser_maintenance()`); expect(await one(`select status, reason from captures where id = $1`, c.capture)).toEqual({ status: "failed", reason: "internal" });
});
