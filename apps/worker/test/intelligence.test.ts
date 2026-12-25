import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, emptyIdentity, emptyResult, type ExtractionResult } from "@ptp/engine";
import { db, makeAdmin, makeUser, watch } from "../../../tests/db/helpers";
import type { Insight, Replayer } from "../src/intelligence";
import { runJob, type Extraction, type ExtractionRequest, type Extractor, type Job } from "../src/jobs";
import { relayOperator, type OperatorBrowser } from "../src/operator";

type U = Awaited<ReturnType<typeof makeAdmin>>;
let ops: U, n = 0;
beforeAll(async () => { ops = await makeAdmin("operations_admin"); });
beforeEach(async () => { await db.query(`delete from monitoring_jobs`); await db.query(`update browser_sessions set status = 'closed', ended_at = now() where status in ('requested', 'opening', 'open')`); await db.query(`insert into browser_workers (reader_id, started_at) values ('test', now()) on conflict (reader_id) do update set last_seen_at = now()`); });
afterAll(() => db.end());

const one = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows[0];
const rpc = async (fn: string, args: object, u = ops) => { const r = await u.client.rpc(fn, args); return r.error ? r.error.message : r.data; };
const ok = async (fn: string, args: object, u = ops) => { const r = await u.client.rpc(fn, args); if (r.error) throw new Error(`${fn}: ${r.error.message}`); return r.data; };
/** A new store for each test, so what one test teaches does not leak into another. */
async function store(pages = 1) {
  const domain = `shop${Date.now()}x${n++}.example`, id = (await one(`insert into retailers (name, homepage) values ($1, $2) returning id`, domain, `https://${domain}`)).id as string;
  await db.query(`insert into retailer_domains values ($1, $2)`, [domain, id]); await db.query(`insert into retailer_access_policies (retailer_id, min_delay_seconds) values ($1, 1)`, [id]); await db.query(`insert into retailer_adapters (retailer_id) values ($1)`, [id]);
  const listings: string[] = []; for (let i = 0; i < pages; i++) listings.push((await one(`insert into product_listings (retailer_id, url, title) values ($1, $2, 'Lamp') returning id`, id, `https://${domain}/products/${i}`)).id);
  return { id, domain, listings, url: (i: number | string) => `https://${domain}/products/${i}` };
}
const features = ["data:Offer", "data:Product", "heading:h1.lamp", "price:span.lamp-amount", "buy-button"];
const insight = (x: Partial<Insight> = {}): Insight => ({ structure: { fingerprint: "f1", features }, readiness: { outcome: "ready", ms: 900, signals: [] }, browserMs: 0, requests: 1, bytes: 1000, shot: null, snapshot: null, proposal: null, test: null, ...x });
const res = (cents: number | null, x: Partial<ExtractionResult> = {}): ExtractionResult => emptyResult("https://x.example/", cents === null ? "extraction_failed" : "confirmed", cents === null ? "no_price" : null,
  { amountCents: cents, currency: cents === null ? null : "AUD", product: { ...emptyIdentity(), name: "Lamp", brand: "Acme", model: "LX100" }, stock: "in_stock", method: "static", durationMs: 1000, confidence: { score: 80, signals: [], agreement: 15, penalties: [] }, ...x });
const asked: ExtractionRequest[] = [];
const say = (r: ExtractionResult, i: Partial<Insight> = {}): Extractor => async (q) => { asked.push(q); return { result: { ...r, url: q.url }, httpStatus: 200, retryAfterSeconds: null, insight: insight(i) } satisfies Extraction; };
const check = async (listing: string, r: ExtractionResult, i: Partial<Insight> = {}) => { const j = (await db.query(`insert into monitoring_jobs (kind, listing_id, status, attempts, max_attempts) values ('monitor', $1, 'running', 4, 4) returning *`, [listing])).rows[0] as Job; await runJob(db, j, say(r, i)); return j; };
/** Runs whatever is queued of one kind. */
const drain = async (kind: string, ex: Extractor, replay?: Replayer) => { let k = 0; for (;;) { const j = (await db.query(`update monitoring_jobs set status = 'running', attempts = attempts + 1 where id = (select id from monitoring_jobs where kind = $1 and status = 'queued' limit 1) returning *`, [kind])).rows[0] as Job | undefined; if (!j) return k; k++; await runJob(db, j, ex, undefined, replay); } };
const config = { ...DEFAULT_CONFIG, selectors: [{ kind: "current" as const, css: "span.lamp-amount" }] };
const proposal = { config, basis: ["price found at span.lamp-amount"], priceCents: 5000 };
const pass = say(res(5000), { test: { passed: true, reason: "matches the price other signals confirm", cents: 5000, expected: 5000 } });
const health = (id: string) => one(`select runs, confirmed, selector_misses as misses, structure_changes as changed, restrictions as refused, visits from adapter_health_daily where retailer_id = $1`, id);
const tasks = async (id: string) => (await db.query(`select kind, status, occurrences from review_tasks where retailer_id = $1 order by created_at, kind`, [id])).rows;

describe("learning from readings", () => {
  it("remembers page designs only from confirmed readings, and counts health", async () => {
    const s = await store(); await check(s.listings[0]!, res(null), { structure: { fingerprint: "bad", features: ["x"] } }); await check(s.listings[0]!, res(5000)); await check(s.listings[0]!, res(5000));
    expect((await db.query(`select fingerprint, seen from page_templates where retailer_id = $1`, [s.id])).rows).toEqual([{ fingerprint: "f1", seen: 2 }]); expect(await health(s.id)).toMatchObject({ runs: 3, confirmed: 2, visits: 3 });
  });
  it("asks a person when a page changes, keeps one picture a day, and closes the task when it reads well again", async () => {
    const s = await store(), l = s.listings[0]!, other = { structure: { fingerprint: "f2", features: ["heading:h1", "price:b.total"] }, shot: { data: Buffer.from("ffd8ff00", "hex").toString("base64"), width: 10, height: 10 } }; await check(l, res(5000));
    await check(l, res(null), other); await check(l, res(null), other); expect(await tasks(s.id)).toEqual([{ kind: "page_changed", status: "open", occurrences: 2 }]); expect((await db.query(`select 1 from diagnostic_shots where listing_id = $1`, [l])).rowCount).toBe(1);
    const t = (await ok("admin_review_tasks", { p_status: "open", p_kind: "page_changed" })).rows.find((x: { retailer_id: string }) => x.retailer_id === s.id); const more = (await ok("admin_review_tasks", { p_id: t.id })).rows[0].more; expect(more.readings).toHaveLength(2); expect(Buffer.from(await ok("admin_shot", { p_kind: "reading", p_id: more.shot }), "base64").toString("hex")).toBe("ffd8ff00");
    await check(l, res(5000)); expect((await tasks(s.id))[0]).toMatchObject({ status: "resolved" });
  });
  it("stops visiting a store that refuses three times, and tells a person once", async () => {
    const s = await store(); for (let i = 0; i < 3; i++) { await db.query(`update retailer_access_policies set blocked_until = null where retailer_id = $1`, [s.id]); await check(s.listings[0]!, res(null, { status: "blocked", reason: "challenge" })); }
    // While the pause lasts, a check that was already waiting is dropped without a visit.
    asked.length = 0; await check(s.listings[0]!, res(null, { status: "blocked", reason: "challenge" })); expect(asked).toEqual([]);
    expect(await one(`select access, blocked_until > now() + interval '95 hours' as waits from retailer_access_policies where retailer_id = $1`, s.id)).toEqual({ access: "restricted", waits: true }); expect(await tasks(s.id)).toEqual([{ kind: "restricted_access", status: "open", occurrences: 3 }]);
    expect(await rpc("admin_open_browser", { p_retailer: s.id, p_url: s.url(0), p_listing: null, p_task: null, p_reason: "look" })).toBe("store_closed"); expect(await rpc("admin_start_discovery", { p_url: s.url(0), p_domain: s.domain, p_reason: "look" })).toBe("store_closed");
    asked.length = 0; await check(s.listings[0]!, res(5000)); expect(asked).toEqual([]);
  });
  it("asks at once about a doubtful first price, and later only after a second look", async () => {
    const s = await store(2), doubt = res(5000, { status: "unverified", confidence: { score: 30, signals: [], agreement: 0, penalties: [] } }); await check(s.listings[0]!, doubt); expect(await tasks(s.id)).toEqual([{ kind: "ambiguous_price", status: "open", occurrences: 1 }]);
    await check(s.listings[1]!, res(5000)); await check(s.listings[1]!, doubt); expect(await tasks(s.id)).toHaveLength(1); await check(s.listings[1]!, doubt); expect(await tasks(s.id)).toHaveLength(2);
  });
  it("records a mismatch of product or currency", async () => { const s = await store(), l = s.listings[0]!; await check(l, res(5000)); await check(l, res(5000, { currency: "USD" })); await check(l, res(5000, { product: { ...emptyIdentity(), name: "Kettle", brand: "Other", model: "ZZ999", gtins: ["9300601131389"] } })); expect(await one(`select currency_mismatches as c, identity_mismatches as i from adapter_health_daily where retailer_id = $1`, s.id)).toEqual({ c: 1, i: 1 }); });
});

describe("store rules", () => {
  it("studies a new store, tests on other products, and waits for a person before using anything", async () => {
    const s = await store(5); for (const l of s.listings) await check(l, res(5000));
    expect(await one(`select count(*)::int as n from monitoring_jobs where kind = 'discover' and retailer_id = $1`, s.id)).toEqual({ n: 1 }); asked.length = 0; await drain("discover", say(res(5000), { proposal })); expect(asked[0]!.mode).toBe("discover");
    const v = await one(`select id, status, origin from retailer_adapter_versions where retailer_id = $1`, s.id); expect(v).toMatchObject({ status: "testing", origin: "discovery" }); expect(await rpc("admin_adapter_version", { p_id: v.id, p_action: "activate", p_urls: null, p_reason: "looks fine" })).toBe("not_tested");
    expect(await drain("adapter_test", pass)).toBe(4); expect(asked[1]).toMatchObject({ mode: "test", saved: { revision: 1, approved: false } }); expect((await one(`select status from retailer_adapter_versions where id = $1`, v.id)).status).toBe("tested");
    asked.length = 0; await check(s.listings[0]!, res(5000)); expect(asked[0]!.saved).toBeNull();
    await ok("admin_adapter_version", { p_id: v.id, p_action: "activate", p_urls: null, p_reason: "tested on four pages" }); await check(s.listings[0]!, res(5000)); expect(asked[1]!.saved).toMatchObject({ revision: 1, approved: true });
    expect(await one(`select actor_id, reason from administrator_audit_logs where action = 'adapter.activate' and target_id = $1`, v.id)).toEqual({ actor_id: ops.id, reason: "tested on four pages" }); expect((await tasks(s.id)).every((t) => t.status === "resolved")).toBe(true);
  });
  it("cannot be switched on in the database without an approval", async () => { const s = await store(); await expect(db.query(`insert into retailer_adapter_versions (retailer_id, revision, status, origin, config) values ($1, 1, 'active', 'discovery', '{}')`, [s.id])).rejects.toThrow(/check constraint/); });
  it("keeps a version out when any page fails or too few prove it", async () => {
    const s = await store(5); const add = async (cfg: object) => (await one(`select private.add_version($1, 'discovery', $2, '{}', null, null) as id`, s.id, JSON.stringify(cfg))).id as string; await db.query(`update product_listings set last_status = 'confirmed', last_confirmed_at = now() where retailer_id = $1`, [s.id]);
    const v = await add({ method: "static" }); let k = 0; await drain("adapter_test", async (q) => (++k === 2 ? say(res(100), { test: { passed: false, reason: "read a different price", cents: 100, expected: 5000 } }) : pass)(q)); expect((await one(`select status from retailer_adapter_versions where id = $1`, v)).status).toBe("failed"); expect(await rpc("admin_adapter_version", { p_id: v, p_action: "activate", p_urls: null, p_reason: "please" })).toBe("not_tested");
    const w = await add({ method: "browser" }); await drain("adapter_test", say(res(null), { test: { passed: null, reason: "no confirmed price to compare with", cents: null, expected: null } })); expect((await one(`select status from retailer_adapter_versions where id = $1`, w)).status).toBe("proposed");
    expect(await rpc("admin_adapter_version", { p_id: w, p_action: "test", p_urls: ["https://elsewhere.example/a"], p_reason: "try more" })).toBe("wrong_store"); expect(await ok("admin_adapter_version", { p_id: w, p_action: "test", p_urls: [s.url(7), s.url(8), s.url(9)], p_reason: "try more" })).toBe(3); await drain("adapter_test", pass); expect((await one(`select status from retailer_adapter_versions where id = $1`, w)).status).toBe("tested");
    expect(await add({ method: "browser" })).toBe(w);
  });
  it("notices rules that stopped matching, prepares a repair, and can go back to the earlier version", async () => {
    const s = await store(4), use = async (cfg: object, rev: number) => { const v = (await one(`insert into retailer_adapter_versions (retailer_id, revision, status, origin, config) values ($1, $2, 'tested', 'operator', $3) returning id`, s.id, rev, JSON.stringify(cfg))).id; for (const i of [1, 2, 3]) await db.query(`insert into adapter_tests (version_id, url, status) values ($1, $2, 'passed')`, [v, s.url(i)]); await ok("admin_adapter_version", { p_id: v, p_action: "activate", p_urls: null, p_reason: "tested" }); return v as string; };
    const v1 = await use(config, 1); await use({ ...config, method: "browser" }, 2); expect(await one(`select status from retailer_adapter_versions where id = $1`, v1)).toEqual({ status: "retired" });
    for (const l of s.listings) await check(l, res(5000, { selectors: { tried: 1, matched: 0 } })); expect(await one(`select health, health_reason from retailer_adapters where retailer_id = $1`, s.id)).toEqual({ health: "poor", health_reason: "the saved price location is missing on 4 of 4 readings" });
    expect((await one(`select payload from monitoring_jobs where kind = 'discover' and retailer_id = $1`, s.id)).payload.origin).toBe("repair"); await drain("discover", say(res(5000), { proposal: { ...proposal, config: { ...config, selectors: [{ kind: "current", css: "b.v2-total" }] } } })); await drain("adapter_test", pass);
    expect((await db.query(`select revision, status, origin from retailer_adapter_versions where retailer_id = $1 order by revision`, [s.id])).rows).toEqual([{ revision: 1, status: "retired", origin: "operator" }, { revision: 2, status: "active", origin: "operator" }, { revision: 3, status: "tested", origin: "repair" }]);
    expect(await ok("admin_rollback_adapter", { p_retailer: s.id, p_reason: "broken since today" })).toBe(1); expect((await one(`select active_version_id from retailer_adapters where retailer_id = $1`, s.id)).active_version_id).toBe(v1); expect(await ok("admin_rollback_adapter", { p_retailer: s.id, p_reason: "use none" })).toBe(0); expect(await rpc("admin_rollback_adapter", { p_retailer: s.id, p_reason: "again" })).toBe("no_change");
  });
  it("refuses a suggestion that breaks the settings rules", async () => { const s = await store(); await ok("admin_start_discovery", { p_url: s.url(0), p_domain: s.domain, p_reason: "new store" }); await drain("discover", say(res(5000), { proposal: { ...proposal, config: { ...config, cookies: "a=b" } as never } })); expect(await one(`select count(*)::int as n from retailer_adapter_versions where retailer_id = $1`, s.id)).toEqual({ n: 0 }); });
  it("adds a store by hand and asks a person when nothing certain was found", async () => {
    const d = `fresh${Date.now()}.example`; const id = await ok("admin_start_discovery", { p_url: `https://www.${d}/products/1`, p_domain: d, p_reason: "asked by a customer" }); await drain("discover", say(res(null))); expect(await tasks(id)).toEqual([{ kind: "new_store", status: "open", occurrences: 1 }]);
    expect(await rpc("admin_start_discovery", { p_url: "https://evil.example/", p_domain: d, p_reason: "wrong host" })).toBe("wrong_store"); expect(await rpc("admin_start_discovery", { p_url: `http://${d}/`, p_domain: d, p_reason: "not secure" })).toBe("wrong_store");
  });
});

describe("the operator's browser", () => {
  const view = (x: object = {}) => ({ url: "", title: "Lamp", shot: { data: Buffer.from("aa", "hex").toString("base64") }, ended: null, note: null, width: 1366, height: 900, scrollY: 0, pageHeight: 2000, ...x });
  const fake = (url: string, x: Partial<OperatorBrowser> = {}) => { const did: string[] = []; const b: OperatorBrowser = { open: async (q) => { did.push(`open ${q.minDelaySeconds}`); return view({ url, result: res(null), snapshot: Buffer.from("page").toString("base64") }); }, act: async (q) => { did.push(q.kind); return view({ url, ...(q.kind === "pick" ? { pick: { text: "$50", cents: 5000, selector: "span.lamp-amount" }, snapshot: Buffer.from("page2").toString("base64") } : {}) }); }, close: async () => { did.push("close"); }, ...x }; return { b, did }; };
  it("goes from a problem to a saved price, a test page and a new rule", async () => {
    const s = await store(1), l = s.listings[0]!, u = await makeUser({ plan: "pro" }); await db.query(`update product_listings set match_status = 'matched' where id = $1`, [l]); const m = await watch(u.id, [l]); await check(l, res(null, { reason: "ambiguous_price" }));
    await db.query(`insert into monitoring_rules (monitored_product_id, type, threshold_cents, cooldown_hours) values ($1, 'price_below', 6000, 0)`, [m]); const task = (await one(`select id from review_tasks where listing_id = $1`, l)).id, { b, did } = fake(s.url(0));
    const id = await ok("admin_open_browser", { p_retailer: null, p_url: null, p_listing: l, p_task: task, p_reason: "find the price" }); expect(await rpc("admin_open_browser", { p_retailer: null, p_url: null, p_listing: l, p_task: null, p_reason: "a second one" })).toBe("session_busy");
    await relayOperator(db, b); expect(await ok("admin_browser_session", { p_id: id })).toMatchObject({ status: "open", mine: true, has_shot: true, has_page: true, view: { title: "Lamp" } }); expect(await ok("admin_shot", { p_kind: "session", p_id: id })).toBe("qg==");
    await ok("admin_browser_action", { p_session: id, p_kind: "pick", p_x: 10, p_y: 20 }); await relayOperator(db, b); expect((await ok("admin_browser_session", { p_id: id })).pick).toMatchObject({ cents: 5000 });
    const other = await makeAdmin("operations_admin"); expect(await rpc("admin_browser_action", { p_session: id, p_kind: "click", p_x: 1, p_y: 1 }, other)).toBe("not_yours"); expect(await rpc("admin_browser_action", { p_session: id, p_kind: "type" })).toBe("bad_input");
    await ok("admin_confirm_page", { p_session: id, p_cents: 5000, p_record: true, p_rule: true, p_reason: "the large price beside the button" }); await ok("admin_browser_action", { p_session: id, p_kind: "close" }); await relayOperator(db, b); expect(did).toEqual(["open 1", "pick", "close"]);
    await drain("human", say(res(null))); expect(await one(`select o.status, o.method, o.amount_cents, o.reviewed_by, l.current_cents from price_observations o join product_listings l on l.id = o.listing_id where o.listing_id = $1 and o.method = 'human'`, l)).toEqual({ status: "confirmed", method: "human", amount_cents: 5000, reviewed_by: ops.id, current_cents: 5000 });
    expect((await db.query(`select 1 from alerts where user_id = $1`, [u.id])).rowCount).toBe(1); expect((await one(`select status from review_tasks where id = $1`, task)).status).toBe("resolved");
    const replays: object[] = []; const replay: Replayer = async (q) => { replays.push(q); return q.propose ? { result: res(5000), test: null, proposal } : { result: res(5000), test: { passed: true, reason: "matches the price a person confirmed", cents: 5000, expected: 5000 }, proposal: null }; }; await drain("discover", say(res(null)), replay); expect(replays[0]).toMatchObject({ knownCents: 5000, picked: "span.lamp-amount", propose: true, snapshot: Buffer.from("page2").toString("base64") });
    await drain("adapter_test", pass, replay); expect(await one(`select origin, status, created_by from retailer_adapter_versions where retailer_id = $1`, s.id)).toEqual({ origin: "operator", status: "proposed", created_by: ops.id });
    expect((await db.query(`select action from administrator_audit_logs where target_id = $1 order by id`, [id])).rows.map((r) => r.action)).toEqual(["browser.open", "browser.confirm_page", "browser.close"]);
  });
  it("ends for good when the store asks for a human check", async () => {
    const s = await store(1), { b } = fake(s.url(0), { act: async () => view({ ended: "store_refused:challenge" }) }); const id = await ok("admin_open_browser", { p_retailer: s.id, p_url: s.url(0), p_listing: null, p_task: null, p_reason: "look" }); await relayOperator(db, b);
    await ok("admin_browser_action", { p_session: id, p_kind: "click", p_x: 1, p_y: 1 }); await relayOperator(db, b); expect(await ok("admin_browser_session", { p_id: id })).toMatchObject({ status: "closed", end_reason: "store_refused:challenge" });
    expect(await rpc("admin_browser_action", { p_session: id, p_kind: "look" })).toBe("session_over"); expect(await rpc("admin_open_browser", { p_retailer: s.id, p_url: s.url(0), p_listing: null, p_task: null, p_reason: "again" })).toBe("store_closed"); expect((await tasks(s.id))[0]).toMatchObject({ kind: "restricted_access" });
  });
  it("keeps to the store, its spacing and its own time, and clears what it saw", async () => {
    const s = await store(1), { b, did } = fake(s.url(0)); expect(await rpc("admin_open_browser", { p_retailer: s.id, p_url: "https://elsewhere.example/", p_listing: null, p_task: null, p_reason: "look" })).toBe("wrong_store"); expect(await rpc("admin_open_browser", { p_retailer: s.id, p_url: `https://${s.domain}.evil.example/`, p_listing: null, p_task: null, p_reason: "look" })).toBe("wrong_store");
    await db.query(`update retailer_access_policies set last_request_at = now(), min_delay_seconds = 60 where retailer_id = $1`, [s.id]); const id = await ok("admin_open_browser", { p_retailer: s.id, p_url: s.url(0), p_listing: null, p_task: null, p_reason: "look" }); await relayOperator(db, b); expect(did).toEqual([]); await db.query(`update retailer_access_policies set last_request_at = null where retailer_id = $1`, [s.id]); await relayOperator(db, b); expect(did).toEqual(["open 60"]);
    await db.query(`update browser_sessions set opened_at = now() - interval '1 hour' where id = $1`, [id]); await db.query(`select private.recover_browser()`); expect((await ok("admin_browser_session", { p_id: id })).end_reason).toBe("time_limit");
    await db.query(`update browser_sessions set ended_at = now() - interval '2 hours' where id = $1`, [id]); await db.query(`select private.recover_browser()`); expect(await ok("admin_browser_session", { p_id: id })).toMatchObject({ has_shot: false, has_page: false });
  });
  it("tells the operator when the price reader is off", async () => { await db.query(`update browser_workers set last_seen_at = now() - interval '1 hour'`); const s = await store(); expect(await rpc("admin_open_browser", { p_retailer: s.id, p_url: s.url(0), p_listing: null, p_task: null, p_reason: "look" })).toBe("reader_offline"); });
});

describe("prices a person enters", () => {
  it("work for a closed store, accept a big change, and still catch a slipped decimal point", async () => {
    const s = await store(), l = s.listings[0]!; await check(l, res(100000)); await db.query(`update retailer_access_policies set access = 'restricted' where retailer_id = $1`, [s.id]);
    await ok("admin_record_price", { p_listing: l, p_cents: 45000, p_stock: "in_stock", p_reason: "seen in the store" }); await drain("human", say(res(null))); expect((await one(`select current_cents from product_listings where id = $1`, l)).current_cents).toBe(45000);
    await ok("admin_record_price", { p_listing: l, p_cents: 450, p_stock: null, p_reason: "typed too fast" }); await drain("human", say(res(null))); expect(await one(`select current_cents, last_status from product_listings where id = $1`, l)).toEqual({ current_cents: 45000, last_status: "price_changed_unexpectedly" });
    expect(await rpc("admin_record_price", { p_listing: l, p_cents: 0, p_stock: null, p_reason: "nothing" })).toBe("bad_input");
  });
});

describe("shared schedules", () => {
  // The built-in sale dates, such as Boxing Day, would change the results on those days.
  beforeAll(async () => { await db.query(`update retailer_promotions set starts_at = starts_at - interval '60 days', ends_at = ends_at - interval '60 days' where retailer_id is null and now() between starts_at and ends_at`); });
  it("gives a hundred customers of one page a single check", async () => {
    const s = await store(1), l = s.listings[0]!; const plan = (await one(`select id from subscription_plans where code = 'premium'`)).id;
    const ids = (await db.query(`insert into auth.users (instance_id, id, aud, role, email, email_confirmed_at, raw_user_meta_data) select '00000000-0000-0000-0000-000000000000', gen_random_uuid(), 'authenticated', 'authenticated', 'crowd' || g || 'x' || $1 || '@example.test', now(), '{}' from generate_series(1, 100) g returning id`, [Date.now()])).rows.map((r) => r.id as string);
    await db.query(`insert into subscriptions (user_id, plan_id, status, source, current_period_start, current_period_end) select unnest($1::uuid[]), $2, 'active', 'admin_grant', now(), now() + interval '30 days'`, [ids, plan]);
    const items = (await db.query(`insert into monitored_products (user_id, name, interval_minutes) select unnest($1::uuid[]), 'Lamp', 720 returning id`, [ids])).rows.map((r) => r.id as string); await db.query(`insert into monitored_listings (monitored_product_id, listing_id) select unnest($1::uuid[]), $2`, [items, l]);
    await db.query(`update product_listings set next_check_at = now() where id = $1`, [l]); await Promise.all([1, 2, 3].map(() => db.query(`select private.enqueue_due_checks(500)`))); expect((await db.query(`select 1 from monitoring_jobs where listing_id = $1`, [l])).rowCount).toBe(1); await db.query(`delete from monitoring_jobs`); await check(l, res(5000));
    expect((await db.query(`select 1 from price_observations where listing_id = $1`, [l])).rowCount).toBe(1); expect(await one(`select check_profile, check_reason from product_listings where id = $1`, l)).toEqual({ check_profile: "active", check_reason: "several customers watch it" });
    const sum = await ok("admin_schedule_summary", {}); expect(sum.watches - sum.pages).toBeGreaterThanOrEqual(99);
  });
  it("looks more often during a sale, near a target and after a restock, within the plan", async () => {
    const s = await store(1), l = s.listings[0]!, u = await makeUser({ plan: "premium" }), m = await watch(u.id, [l], null, 1440); await db.query(`update retailer_access_policies set min_interval_minutes = 60 where retailer_id = $1`, [s.id]);
    const seen = () => one(`select check_profile as p, round(extract(epoch from next_check_at - last_checked_at) / 60)::int as m from product_listings where id = $1`, l), near = (x: number, y: number) => Math.abs(x - y) <= y * 0.06; await check(l, res(10000)); expect((await seen()).p).toBe("standard");
    await db.query(`insert into monitoring_rules (monitored_product_id, type, threshold_cents) values ($1, 'price_below', 9900)`, [m]); await check(l, res(10000)); let x = await seen(); expect(x.p).toBe("high_interest"); expect(near(x.m, 360)).toBe(true); await db.query(`delete from monitoring_rules where monitored_product_id = $1`, [m]);
    await ok("admin_save_promotion", { p_id: null, p_name: "Test sale", p_retailer: s.id, p_starts: new Date(Date.now() - 1000).toISOString(), p_ends: new Date(Date.now() + 1e8).toISOString(), p_reason: "their sale" }); await check(l, res(10000)); x = await seen(); expect(x.p).toBe("active"); expect(near(x.m, 720)).toBe(true);
    await check(l, res(10000, { stock: "out_of_stock" })); await check(l, res(10000)); x = await seen(); expect(x.p).toBe("event"); expect(near(x.m, 180)).toBe(true);
    await db.query(`update retailer_access_policies set min_interval_minutes = 1000 where retailer_id = $1`, [s.id]); await check(l, res(10000)); expect((await seen()).m).toBeGreaterThanOrEqual(1000);
  });
  it("holds quiet browser pages back once the day's browser time is used", async () => {
    const s = await store(1), l = s.listings[0]!, u = await makeUser({ plan: "pro" }); await watch(u.id, [l]); await db.query(`update retailer_adapters set prefer_browser_until = now() + interval '1 day' where retailer_id = $1`, [s.id]); await db.query(`insert into adapter_health_daily (retailer_id, day, browser_ms) values ($1, (now() at time zone 'Australia/Sydney')::date, 10000000000)`, [s.id]); await db.query(`update product_listings set next_check_at = now() where id = $1`, [l]);
    const queued = async () => { await db.query(`select private.enqueue_due_checks(500)`); return (await db.query(`select 1 from monitoring_jobs where listing_id = $1`, [l])).rowCount; }; expect(await queued()).toBe(0); await db.query(`update adapter_health_daily set browser_ms = 0 where retailer_id = $1`, [s.id]); expect(await queued()).toBe(1);
  });
});

describe("administration", () => {
  it("shows stores, cost and capacity, and says which stores are supported", async () => {
    const s = await store(3); for (const l of s.listings) await check(l, res(5000), { browserMs: 6000, bytes: 1e6 }); const row = (await ok("admin_store_intelligence", { p_id: s.id }))[0]; expect(row).toMatchObject({ support: "supported", runs: 3, confirmed: 3, browser_visits: 3, detail: { designs: [{ seen: 3 }] } });
    const o = await ok("admin_browser_overview", {}); expect(o.totals.browser_ms).toBeGreaterThanOrEqual(18000); expect(o.readers.some((r: { online: boolean }) => r.online)).toBe(true); expect(o.settings.hosting_cost_usd_month).toBe(32);
    expect((await ok("admin_store_intelligence", { p_id: (await store()).id }))[0].support).toBe("untested");
  });
  it("checks settings and keeps a record", async () => {
    expect(await rpc("admin_browser_setting", { p_key: "daily_browser_minutes", p_value: 5, p_reason: "too low" })).toBe("bad_input"); expect(await rpc("admin_browser_setting", { p_key: "maintenance_mode", p_value: true, p_reason: "not mine" })).toBe("setting_locked"); expect(await rpc("admin_save_profile", { p_code: "event", p_minutes: 5, p_reason: "too fast" })).toBe("bad_input");
    await ok("admin_save_profile", { p_code: "event", p_minutes: 240, p_reason: "ease load" }); await ok("admin_save_profile", { p_code: "event", p_minutes: 180, p_reason: "as before" }); expect((await one(`select count(*)::int as n from administrator_audit_logs where action = 'schedule.profile' and actor_id = $1`, ops.id)).n).toBe(2);
  });
  it("cleans up, and gives nothing directly to a signed-in person", async () => {
    await db.query(`select private.browser_maintenance()`); for (const t of ["retailer_adapter_versions", "browser_sessions", "diagnostic_shots", "adapter_test_pages", "review_tasks"]) expect((await ops.client.from(t).select("*")).error?.message, t).toMatch(/permission denied/);
  });
});
