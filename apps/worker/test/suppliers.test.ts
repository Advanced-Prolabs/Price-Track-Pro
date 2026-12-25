import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { anon, db, makeAdmin, makeUser, watch } from "../../../tests/db/helpers";
import { runJob, type Extractor, type Job } from "../src/jobs";

type U = Awaited<ReturnType<typeof makeAdmin>>; type Answer = { status: number; body: Record<string, unknown> };
let ops: U, n = 0;
beforeAll(async () => { ops = await makeAdmin("operations_admin"); });
beforeEach(async () => { await db.query(`delete from monitoring_jobs`); await db.query(`update data_sources set enabled = false`); });
afterAll(() => db.end());
const one = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows[0];
const rpc = async (fn: string, args: object) => { const r = await ops.client.rpc(fn, args); if (r.error) throw new Error(r.error.message); return r.data; };
const sign = (key: string, t: number, body: string) => `t=${t},v1=${createHmac("sha256", key).update(`${t}.${body}`).digest("hex")}`;
const now = () => Math.floor(Date.now() / 1000), never: Extractor = async () => { throw new Error("the store was visited"); };
/** A store that refuses our checks, with one page that a customer follows. */
async function store(query = "") {
  const domain = `sup${Date.now()}x${n++}.com`, id = (await one(`insert into retailers (name, homepage) values ($1, $2) returning id`, domain, `https://${domain}`)).id as string, url = `https://www.${domain}/products/lamp${query}`;
  await db.query(`insert into retailer_domains values ($1, $2)`, [domain, id]); await db.query(`insert into retailer_access_policies (retailer_id, access) values ($1, 'restricted')`, [id]); await db.query(`insert into retailer_adapters (retailer_id) values ($1)`, [id]);
  const listing = (await one(`insert into product_listings (retailer_id, url, title, last_status, last_reason, next_check_at) values ($1, $2, 'Acme Lamp', 'blocked', 'policy_restricted', now() + interval '1 day') returning id`, id, url)).id as string;
  const u = await makeUser({ plan: "pro" }); await watch(u.id, [listing], null, 5);
  return { id, domain, listing, url, u };
}
/** Staff who read the pages themselves, unless it says otherwise. */
const connect = async (stores: string[], live = true, p_entry = "manual") => { const c = (await rpc("admin_add_supplier", { p_name: "The analyst", p_basis: "Agreement of 24 December", p_stores: stores, p_entry, p_reason: "test" })) as { id: string; key: string }; if (live) await rpc("admin_supplier", { p_id: c.id, p_action: "live", p_stores: null, p_reason: "test" }); return c; };
const post = async (c: { id: string; key: string }, body: object | string, t = now()) => { const b = typeof body === "string" ? body : JSON.stringify(body), r = await anon().rpc("supplier_event", { p_supplier: c.id, p_signature: sign(c.key, t, b), p_body: b }); if (r.error) throw r.error; return r.data as Answer; };
const list = async (c: { id: string; key: string }) => { const r = await anon().rpc("supplier_products", { p_supplier: c.id, p_signature: sign(c.key, now(), "") }); if (r.error) throw r.error; return r.data as Answer & { body: { products: { productId: string; url: string }[]; mode: string } }; };
/** A price that a staff member read. The extra fields are ones we ignore. */
const price = (s: { listing: string; url: string }, cents: number, x: object = {}) => ({ eventId: `evt_${Date.now()}_${n++}`, eventType: "price.monitor.result", executionId: "exe_1", monitorId: "mon_1", productId: s.listing, status: "success", observedAt: new Date().toISOString(), trigger: "scheduled", attempt: 1, monitorStatus: "active", productName: null, price: cents / 100, currency: "AUD", availability: "In stock", confidence: 0.95, extractionMethod: "manual", enteredBy: "S-12", priceType: "current", rrp: null, sourceUrl: s.url, ...x });
/** What the tracker does every half minute. */
const track = async () => { await db.query(`select private.enqueue_due_checks(50)`); for (;;) { const j = (await db.query(`update monitoring_jobs set status = 'running', attempts = attempts + 1 where id = (select id from monitoring_jobs where status = 'queued' and run_at <= now() limit 1) returning *`)).rows[0] as Job | undefined; if (!j) return; await runJob(db, j, never); } };
const state = async (l: string) => (await one(`select public.monitoring_state(l) as s from product_listings l where id = $1`, l)).s;
const due = (l: string) => db.query(`update product_listings set next_check_at = now() where id = $1`, [l]);

describe("a price from a supplier", () => {
  it("becomes the product's price without a visit to the store, and an alert when it falls", async () => {
    const s = await store(), c = await connect([s.id]); expect(await state(s.listing)).toBe("unavailable");
    expect((await list(c)).body).toMatchObject({ mode: "live", products: [{ productId: s.listing, url: s.url }] });
    expect(await post(c, price(s, 119800, { rrp: 1999 }))).toEqual({ status: 200, body: { result: "accepted" } }); await track();
    expect(await state(s.listing)).toBe("active"); expect(await one(`select current_cents, original_cents, stock, last_status from product_listings where id = $1`, s.listing)).toEqual({ current_cents: 119800, original_cents: 199900, stock: "in_stock", last_status: "confirmed" });
    expect(await one(`select channel, status from price_observations where listing_id = $1`, s.listing)).toEqual({ channel: "feed", status: "confirmed" });
    await db.query(`insert into monitoring_rules (monitored_product_id, type, threshold_cents) select monitored_product_id, 'price_below', 110000 from monitored_listings where listing_id = $1`, [s.listing]);
    await post(c, price(s, 105000)); await track(); expect((await one(`select current_cents from product_listings where id = $1`, s.listing)).current_cents).toBe(105000); expect((await one(`select count(*)::int as n from alerts where listing_id = $1`, s.listing)).n).toBe(1);
  });
  it("is one look at the store: it isn't read twice, and a price nobody renews is shown as late", async () => {
    const s = await store(), c = await connect([s.id]); await post(c, price(s, 5000)); await track(); const at = (await one(`select last_confirmed_at from product_listings where id = $1`, s.listing)).last_confirmed_at;
    await due(s.listing); await track(); expect((await one(`select last_confirmed_at from product_listings where id = $1`, s.listing)).last_confirmed_at).toEqual(at);
    await db.query(`update product_listings set last_confirmed_at = now() - interval '25 hours' where id = $1`, [s.listing]); expect(await state(s.listing)).toBe("delayed");
    await post(c, price(s, 5000)); await track(); expect(await state(s.listing)).toBe("active");
  });
  it("waits for a second message when it is far from the last price", async () => {
    const s = await store(), c = await connect([s.id]); await post(c, price(s, 100000)); await track(); await post(c, price(s, 40000)); await track();
    expect(await one(`select current_cents, last_status from product_listings where id = $1`, s.listing)).toEqual({ current_cents: 100000, last_status: "price_changed_unexpectedly" });
    await due(s.listing); await track(); expect((await one(`select current_cents from product_listings where id = $1`, s.listing)).current_cents).toBe(100000);
    await post(c, price(s, 40000)); await track(); expect((await one(`select current_cents from product_listings where id = $1`, s.listing)).current_cents).toBe(40000);
  });
  it("is counted once however often it is sent, and an older one doesn't replace it", async () => {
    const s = await store(), c = await connect([s.id]), e = price(s, 5000); await post(c, e); expect(await post(c, e)).toEqual({ status: 200, body: { result: "accepted", duplicate: true } });
    expect(await post(c, price(s, 4000, { observedAt: new Date(Date.now() - 3600_000).toISOString() }))).toEqual({ status: 200, body: { result: "noted", reason: "newer_price_known" } }); expect(await one(`select times from supplier_events where event_id = $1`, e.eventId)).toEqual({ times: 2 });
  });
  it("is refused, with the reason, when it can't be trusted", async () => {
    const s = await store("?variant=12"), other = await store(), c = await connect([s.id]), why = async (x: object) => { const r = await post(c, price(s, 5000, x)); return [r.status, r.body.reason]; };
    expect(await why({ productId: other.listing })).toEqual([422, "unknown_product"]); expect(await why({ productId: "nothing" })).toEqual([422, "unknown_product"]); expect(await why({ price: 0 })).toEqual([422, "bad_price"]); expect(await why({ price: "50" })).toEqual([422, "bad_price"]); expect(await why({ price: 1.234 })).toEqual([422, "bad_price"]);
    expect(await why({ currency: "USD" })).toEqual([422, "not_aud"]); expect(await why({ confidence: 0.4 })).toEqual([422, "low_confidence"]); expect(await why({ observedAt: "soon" })).toEqual([422, "bad_time"]); expect(await why({ observedAt: new Date(Date.now() - 7 * 3600_000).toISOString() })).toEqual([200, "too_old"]);
    for (const u of [undefined, "https://www.google.com/search?q=lamp", `https://${s.domain}/products/lamp`, `https://${s.domain}/products/lamp?variant=13`, `https://${s.domain}/products/lamp-2?variant=12`, `https://evil${s.domain}/products/lamp?variant=12`]) expect(await why({ sourceUrl: u }), String(u)).toEqual([422, "wrong_page"]);
    expect(await why({ status: "failed", errorCode: "CAPTCHA_REQUIRED", price: undefined })).toEqual([200, "CAPTCHA_REQUIRED"]); expect((await one(`select count(*)::int as n from source_items i join data_sources d on d.id = i.source_id where d.supplier_id = $1`, c.id)).n).toBe(0);
    expect(await why({ sourceUrl: `https://${s.domain}/products/lamp/?utm_source=x&variant=12#buy` })).toEqual([200, undefined]);
    for (const [b, e] of [["{", "not_json"], ["[]", "not_json"], [{ eventType: "x" }, "unknown_event_type"], [{ eventType: "price.monitor.result" }, "bad_event_id"]] as [object | string, string][]) expect(await post(c, b)).toEqual({ status: 400, body: { error: e } });
  });
});
describe("a supplier's key", () => {
  it("is the only way in, for five minutes a signature", async () => {
    const s = await store(), c = await connect([s.id]), e = price(s, 5000), no = (error: string) => ({ status: 401, body: { error } });
    expect(await post({ ...c, key: "0".repeat(64) }, e)).toEqual(no("signature_mismatch")); expect(await post(c, e, now() - 400)).toEqual(no("clock_or_replay")); expect(await post({ ...c, id: crypto.randomUUID() }, e)).toEqual(no("unknown_connection"));
    const b = JSON.stringify(e), sig = sign(c.key, now(), b); for (const [p_signature, p_body] of [[sig, b.replace("50", "10")], ["", b], ["t=1", b]]) expect(((await anon().rpc("supplier_event", { p_supplier: c.id, p_signature, p_body })).data as Answer).status).toBe(401);
    expect((await one(`select count(*)::int as n from supplier_events where supplier_id = $1`, c.id)).n).toBe(0); expect((await one(`select last_refused_why from price_suppliers where id = $1`, c.id)).last_refused_why).toBeTruthy();
  });
  it("records nothing in test mode, and the same message counts once live", async () => {
    const s = await store(), c = await connect([s.id], false), e = price(s, 5000); expect(await post(c, { eventType: "connection.test" })).toEqual({ status: 200, body: { result: "connected", mode: "test" } }); expect(await post(c, price(s, 5000, { productId: "practice", sourceUrl: undefined }))).toEqual({ status: 200, body: { result: "checked", reason: "test_mode" } });
    expect(await post(c, e)).toEqual({ status: 200, body: { result: "checked", reason: "test_mode" } }); await due(s.listing); await track(); expect(await state(s.listing)).toBe("unavailable"); expect((await one(`select current_cents from product_listings where id = $1`, s.listing)).current_cents).toBeNull();
    await rpc("admin_supplier", { p_id: c.id, p_action: "live", p_stores: null, p_reason: "test" }); expect(await post(c, e)).toEqual({ status: 200, body: { result: "accepted" } }); await track(); expect(await state(s.listing)).toBe("active");
    expect(await post(c, price(s, 9900, { productId: "practice" }))).toEqual({ status: 200, body: { result: "checked", reason: "practice" } });
  });
  it("can be replaced with a day's overlap, and closing stops it at once", async () => {
    const s = await store(), c = await connect([s.id]), fresh = (await rpc("admin_supplier", { p_id: c.id, p_action: "new_key", p_stores: null, p_reason: "test" })) as { key: string }, hello = { eventType: "connection.test" };
    expect((await post(c, hello)).status).toBe(200); expect((await post({ ...c, key: fresh.key }, hello)).status).toBe(200); await db.query(`update private.price_supplier_keys set previous_until = now() where supplier_id = $1`, [c.id]); expect((await post(c, hello)).status).toBe(401);
    await rpc("admin_supplier", { p_id: c.id, p_action: "close", p_stores: null, p_reason: "test" }); expect(await post({ ...c, key: fresh.key }, hello)).toEqual({ status: 401, body: { error: "unknown_connection" } }); expect((await list({ ...c, key: fresh.key })).status).toBe(401); expect(await state(s.listing)).toBe("unavailable");
  });
  it("is never shown again, to anybody", async () => {
    const s = await store(), c = await connect([s.id]); expect(JSON.stringify(await rpc("admin_suppliers", {})) + JSON.stringify(await rpc("admin_compatibility", {})) + JSON.stringify((await db.query(`select * from administrator_audit_logs where target_id = $1`, [c.id])).rows)).not.toContain(c.key);
    for (const u of [ops.client, s.u.client, anon()]) for (const t of ["price_suppliers", "supplier_events", "data_sources"]) expect((await u.from(t).select("*")).data ?? []).toEqual([]);
    for (const r of ["anon", "authenticated", "service_role"]) expect((await one(`select has_table_privilege($1, 'private.price_supplier_keys', 'select') as ok`, r)).ok, r).toBe(false);
  });
  it("shows only followed products at its own stores, and never a customer's private page", async () => {
    const s = await store(), other = await store(), c = await connect([s.id]); expect((await list(c)).body.products.map((p) => p.productId)).toEqual([s.listing]); expect(JSON.stringify((await list(c)).body)).not.toContain(s.u.email);
    await rpc("admin_supplier", { p_id: c.id, p_action: "stores", p_stores: [other.id], p_reason: "test" }); expect((await list(c)).body.products.map((p) => p.productId)).toEqual([other.listing]);
    await db.query(`update monitored_products set status = 'paused' where user_id = $1`, [other.u.id]); expect((await list(c)).body.products).toEqual([]);
  });
});
describe("the two kinds of supplier", () => {
  const allow = (id: string) => db.query(`update retailer_access_policies set access = 'allowed' where retailer_id = $1`, [id]), auto = { extractionMethod: "json_ld", enteredBy: undefined };
  it("staff say who read the price, and a program's message is refused there", async () => {
    const s = await store(), c = await connect([s.id]), no = (reason: string) => ({ status: 422, body: { result: "refused", reason } });
    for (const enteredBy of [undefined, "", "Jo Smith", "jo@example.com"]) expect(await post(c, price(s, 5000, { enteredBy })), String(enteredBy)).toEqual(no("staff_needed"));
    expect(await post(c, price(s, 5000, { extractionMethod: "json_ld" }))).toEqual(no("not_by_hand")); expect(await post(c, price(s, 5000, { productId: "practice", ...auto }))).toEqual(no("not_by_hand"));
    const e = price(s, 5000); expect((await post(c, e)).body).toEqual({ result: "accepted" }); expect(await one(`select entered_by, observed_at from supplier_events where event_id = $1`, e.eventId)).toEqual({ entered_by: "S-12", observed_at: new Date(e.observedAt) });
  });
  it("an automated tool gets nothing from a store that refuses automated checks, until its permission is recorded", async () => {
    const s = await store(), c = await connect([s.id], true, "automated"), held = async () => ((await rpc("admin_supplier_asks", {})) as { held: { supplier_id: string; id: string }[] }).held.filter((h) => h.supplier_id === c.id).map((h) => h.id);
    expect((await list(c)).body.products).toEqual([]); expect((await post(c, price(s, 5000, auto))).body).toEqual({ result: "refused", reason: "unknown_product" }); expect(await held()).toEqual([s.id]);
    await db.query(`update retailer_access_policies set access = 'unreviewed' where retailer_id = $1`, [s.id]); expect((await list(c)).body.products).toEqual([]);
    await allow(s.id); expect((await list(c)).body.products).toHaveLength(1); expect((await post(c, price(s, 5000, auto))).body).toEqual({ result: "accepted" }); expect(await held()).toEqual([]);
  });
});
describe("asking for a price we couldn't get", () => {
  const got: { body: string; signature: string }[] = [], place = { now: "" }, server = createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => { if (q.url === place.now) got.push({ body: b, signature: String(q.headers["x-pricetrack-signature"]) }); r.writeHead(q.url!.startsWith("/no") ? 500 : 202).end(); }); });
  let base = "";
  beforeAll(async () => { await new Promise<void>((ok) => server.listen(0, "0.0.0.0", ok)); base = `http://${(await one(`select host(inet_client_addr()) as h`)).h}:${(server.address() as { port: number }).port}`; });
  beforeEach(async () => { got.length = 0; place.now = ""; await db.query(`update price_suppliers set ask_url = null`); });
  afterAll(() => { server.close(); });
  // The page only takes a public https address, so a test sets its own directly. Each has its own, because one can arrive after its test.
  const at = (c: { id: string }, path = "/ask") => { place.now = `${path}/${c.id}`; return db.query(`update price_suppliers set ask_url = $2 where id = $1`, [c.id, base + place.now]); };
  const round = () => db.query(`select private.enqueue_due_checks(50)`), asked = async (l: string) => (await one(`select count(*)::int as n from supplier_asks where listing_id = $1`, l)).n as number, later = () => db.query(`update supplier_asks set asked_at = asked_at - interval '2 days'`);
  const arrived = (k: number) => expect.poll(() => got.length, { timeout: 15_000, interval: 200 }).toBe(k);
  it("sends the product, signed with the connection's key, and takes the answer", async () => {
    const s = await store(), c = await connect([s.id]); await at(c); await round(); await arrived(1);
    expect(got[0]!.signature).toBe(sign(c.key, Number(/^t=(\d+)/.exec(got[0]!.signature)?.[1]), got[0]!.body)); const b = JSON.parse(got[0]!.body);
    expect(b).toEqual({ eventType: "price.request", requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), requestedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:]+Z$/), reason: "not_visited", currency: "AUD", productId: s.listing, productName: "Acme Lamp", url: s.url, store: s.domain }); expect(got[0]!.body).not.toContain(s.u.email);
    expect((await post(c, price(s, 5000))).body).toEqual({ result: "accepted" }); await track(); expect(await state(s.listing)).toBe("active");
    await expect.poll(async () => { await round(); return (await one(`select status from supplier_asks where id = $1`, b.requestId)).status; }, { timeout: 15_000 }).toBe(202);
    expect(((await rpc("admin_supplier_asks", {})) as { asks: { id: string; status: number; answer: string }[] }).asks.find((a) => a.id === b.requestId)).toMatchObject({ status: 202, answer: "accepted" });
  });
  it("asks again at each later check, and not before", async () => {
    const s = await store(), c = await connect([s.id]); await at(c, "/no"); await round(); await round(); expect(await asked(s.listing)).toBe(1);
    await later(); await round(); expect(await asked(s.listing)).toBe(2);
    await later(); await db.query(`update product_listings set last_status = 'confirmed', last_confirmed_at = now() where id = $1`, [s.listing]); await round(); expect(await asked(s.listing)).toBe(2);
  });
  it("where we do visit the store, asks only after a check that found no price", async () => {
    const s = await store(), c = await connect([s.id], true, "automated"); await at(c); await db.query(`update retailer_access_policies set access = 'allowed' where retailer_id = $1`, [s.id]);
    const last = (status: string, reason: string | null) => db.query(`update product_listings set last_status = $2::observation_status, last_reason = $3, last_checked_at = now(), next_check_at = now() + interval '1 day' where id = $1`, [s.listing, status, reason]);
    await last("confirmed", null); await round(); expect(await asked(s.listing)).toBe(0); await last("extraction_failed", "not_found"); await round(); expect(await asked(s.listing)).toBe(0);
    await last("extraction_failed", "price_not_found"); await round(); expect(await asked(s.listing)).toBe(1); await later(); await db.query(`update product_listings set last_checked_at = now() - interval '3 days' where id = $1`, [s.listing]); await round(); expect(await asked(s.listing)).toBe(1); await last("extraction_failed", "price_not_found"); await round(); expect(await asked(s.listing)).toBe(2);
  });
  it("never asks in test mode, without an address, after closing, or an automated tool about a store that refuses", async () => {
    const s = await store(), test = await connect([s.id], false), none = await connect([s.id]), closed = await connect([s.id]), tool = await connect([s.id], true, "automated"); for (const c of [closed, tool, test]) await at(c); await rpc("admin_supplier", { p_id: closed.id, p_action: "close", p_stores: null, p_reason: "test" });
    await round(); expect(await asked(s.listing)).toBe(0); expect(none.id).toBeTruthy(); await expect(rpc("admin_supplier_practice", { p_id: none.id, p_reason: "test" })).rejects.toThrow("address_needed");
    await rpc("admin_supplier_practice", { p_id: test.id, p_reason: "test" }); await arrived(1); expect(JSON.parse(got[0]!.body)).toMatchObject({ productId: "practice", reason: "practice" }); expect(got[0]!.signature).toBe(sign(test.key, Number(/^t=(\d+)/.exec(got[0]!.signature)?.[1]), got[0]!.body));
  });
  it("takes only a public https address", async () => {
    const s = await store(), c = await connect([s.id]), set = (p_url: string) => rpc("admin_supplier_address", { p_id: c.id, p_url, p_reason: "test" });
    for (const u of ["http://example.com/a", "https://localhost/a", "https://127.0.0.1/a", "https://10.0.0.5:8080/", "https://[::1]/", "https://user:pw@example.com/", "https://box.local/a", "https://db.internal/", "ftp://example.com", "https://example.com/a b"]) await expect(set(u), u).rejects.toThrow("public_address");
    await set("https://prices.example.com:8443/api/requests?x=1"); expect((await one(`select ask_url from price_suppliers where id = $1`, c.id)).ask_url).toBe("https://prices.example.com:8443/api/requests?x=1"); await set(""); expect((await one(`select ask_url from price_suppliers where id = $1`, c.id)).ask_url).toBeNull();
  });
});
