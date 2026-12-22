import { afterAll, describe, expect, it } from "vitest";
import { anon, db, makeListing, makeUser, watch } from "./helpers";
afterAll(() => db.end());
const msg = (r: { error: { message: string } | null }) => r.error?.message;

describe("trial", () => {
  it("lasts exactly 30 days and starts once", async () => {
    const u = await makeUser({ trial: true });
    const t = (await db.query(`select extract(epoch from ends_at - started_at)::int s from trial_records where user_id = $1`, [u.id])).rows[0];
    expect(t.s).toBe(30 * 86400);
    expect(msg(await u.client.rpc("activate_trial"))).toBe("trial_already_used");
  });
  it("cannot be repeated with an address variation or after deleting the account", async () => {
    const tag = `x${Date.now()}`;
    const a = await makeUser({ email: `${tag}.one@gmail.com`, trial: true });
    const b = await makeUser({ email: `${tag}one+again@gmail.com` });
    expect(msg(await b.client.rpc("activate_trial"))).toBe("trial_already_used");
    expect((await a.client.rpc("delete_my_account")).error).toBeNull();
    const c = await makeUser({ email: `${tag}.one@gmail.com` });
    expect(msg(await c.client.rpc("activate_trial"))).toBe("trial_already_used");
  });
  it("needs a verified email address and accepted terms", async () => {
    const u = await makeUser();
    await db.query(`update auth.users set email_confirmed_at = null where id = $1`, [u.id]);
    expect(msg(await u.client.rpc("activate_trial"))).toBe("email_not_verified");
    await db.query(`update auth.users set email_confirmed_at = now() where id = $1`, [u.id]);
    await db.query(`delete from terms_acceptances where user_id = $1`, [u.id]);
    expect(msg(await u.client.rpc("activate_trial"))).toBe("terms_not_accepted");
    await u.client.rpc("accept_legal");
    expect((await u.client.rpc("activate_trial")).error).toBeNull();
  });
  it("records which terms were accepted at registration", async () => {
    const u = await makeUser();
    const { rows } = await db.query(`select kind, version, method, accepted_at from terms_acceptances where user_id = $1 order by kind`, [u.id]);
    expect(rows).toMatchObject([{ kind: "privacy", method: "registration_checkbox" }, { kind: "terms", method: "registration_checkbox" }]);
  });
  it("sends reminders once, expires, and never turns into a paid plan", async () => {
    const u = await makeUser({ trial: true });
    const titles = async () => (await db.query(`select title from notification_events where user_id = $1 order by created_at`, [u.id])).rows.map((r) => r.title);
    await db.query(`update trial_records set ends_at = now() + interval '6 days' where user_id = $1`, [u.id]);
    await db.query(`select private.daily_maintenance()`); await db.query(`select private.daily_maintenance()`);
    expect(await titles()).toEqual(["Your free trial ends in 7 days"]);
    await db.query(`update trial_records set ends_at = now() - interval '1 minute' where user_id = $1`, [u.id]);
    expect((await u.client.rpc("my_entitlement")).data).toBeNull();
    await db.query(`select private.daily_maintenance()`);
    expect((await titles()).at(-1)).toBe("Your free trial has ended");
    expect((await db.query(`select 1 from subscriptions where user_id = $1`, [u.id])).rowCount).toBe(0);
  });
});

describe("plan limits", () => {
  it("caps active products, even for direct writes", async () => {
    const u = await makeUser({ trial: true });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await watch(u.id, []));
    await expect(watch(u.id, [])).rejects.toThrow("limit_products");
    await u.client.from("monitored_products").update({ status: "paused" }).eq("id", ids[0]!);
    await watch(u.id, []);
    expect(msg(await u.client.from("monitored_products").update({ status: "active" }).eq("id", ids[0]!))).toBe("limit_products");
  });
  it("caps retailers, frequency, advanced rules and SMS", async () => {
    const u = await makeUser({ trial: true });
    const ls = []; for (let i = 0; i < 4; i++) ls.push((await makeListing()).listingId);
    const m = await watch(u.id, ls.slice(0, 3), null, 15);
    await expect(db.query(`insert into monitored_listings values ($1, $2)`, [m, ls[3]])).rejects.toThrow("limit_listings");
    expect((await db.query(`select interval_minutes from monitored_products where id = $1`, [m])).rows[0].interval_minutes).toBe(1440);
    const add = (r: object) => u.client.from("monitoring_rules").insert({ monitored_product_id: m, ...r });
    expect((await add({ type: "price_above", threshold_cents: 120000 })).error).toBeNull();
    expect(msg(await add({ type: "new_low" }))).toBe("plan_advanced_rules");
    expect(msg(await add({ type: "price_below", threshold_cents: 1, channels: ["sms"] }))).toBe("plan_sms");
    expect(msg(await add({ type: "price_below", threshold_cents: 1, scope: "listing", listing_id: ls[3] }))).toBe("listing_not_monitored");
  });
  it("gives nothing without a plan or when suspended", async () => {
    const u = await makeUser();
    expect(msg(await u.client.rpc("request_preview", { p_url: "https://www.jbhifi.com.au/products/x" }))).toBe("no_active_plan");
    const s = await makeUser({ plan: "pro" });
    await db.query(`update profiles set status = 'suspended' where id = $1`, [s.id]);
    expect((await s.client.rpc("my_entitlement")).data).toBeNull();
  });
});

describe("shared history", () => {
  it("shows confirmed prices to other customers and names nobody", async () => {
    const { listingId, productId } = await makeListing({ name: "Shared kettle" });
    const a = await makeUser({ plan: "pro" }), b = await makeUser({ plan: "basic" }), none = await makeUser();
    await watch(a.id, [listingId], productId);
    await db.query(`insert into price_observations (listing_id, retailer_id, status, amount_cents, currency, source_url, observed_at)
      select $1, retailer_id, s::observation_status, c, 'AUD', url, now() - d * interval '1 day' from product_listings, (values ('confirmed', 100000, 2), ('confirmed', 80000, 1), ('price_changed_unexpectedly', 1000, 0), ('unverified', 500, 0)) v(s, c, d) where id = $1`, [listingId]);
    await db.query(`insert into price_history_aggregates values ($1, current_date, 80000, 100000, 80000, 2, 'AUD'), ($1, current_date - 300, 70000, 70000, 70000, 1, 'AUD')`, [listingId]);
    const stats = (await b.client.rpc("product_stats", { p_product: productId })).data;
    expect(stats.find((s: { days: number }) => s.days === 30)).toMatchObject({ low_cents: 80000, high_cents: 100000, median_cents: 90000, observations: 2 });
    expect(stats.some((s: { days: number }) => s.days === 365)).toBe(false);
    const hist = (await b.client.rpc("product_history", { p_product: productId })).data;
    expect(hist.map((h: { close_cents: number }) => h.close_cents)).toEqual([80000]);
    expect(JSON.stringify([stats, hist])).not.toContain(a.id);
    expect((await a.client.rpc("product_history", { p_product: productId })).data).toHaveLength(2);
    expect((await none.client.rpc("product_history", { p_product: productId })).data).toEqual([]);
    expect((await b.client.from("price_observations").select("id").eq("listing_id", listingId)).data).toEqual([]);
    expect((await b.client.rpc("search_products", { q: "kettle" })).data.some((p: { id: string }) => p.id === productId)).toBe(true);
  });
  it("survives a customer leaving", async () => {
    const { listingId } = await makeListing();
    const u = await makeUser({ plan: "pro" });
    await watch(u.id, [listingId]);
    await db.query(`insert into price_observations (listing_id, retailer_id, status, amount_cents, currency, source_url) select id, retailer_id, 'confirmed', 100, 'AUD', url from product_listings where id = $1`, [listingId]);
    expect((await u.client.rpc("delete_my_account")).error).toBeNull();
    expect((await db.query(`select 1 from price_observations where listing_id = $1`, [listingId])).rowCount).toBe(1);
    expect((await db.query(`select 1 from profiles where id = $1`, [u.id])).rowCount).toBe(0);
  });
});

describe("jobs", () => {
  it("runs one check for many customers and honours retailer limits", async () => {
    await db.query(`update product_listings set next_check_at = null; `); await db.query(`delete from monitoring_jobs`);
    const x = await makeListing({ retailer: "Bing Lee" }), y = await makeListing({ retailer: "Bing Lee" }), idle = await makeListing({ retailer: "Bing Lee" });
    for (let i = 0; i < 3; i++) await watch((await makeUser({ plan: "pro" })).id, [x.listingId, ...(i ? [] : [y.listingId])]);
    const enqueue = async () => (await db.query(`select private.enqueue_due_checks(100) n`)).rows[0].n;
    expect(await enqueue()).toBe(2); expect(await enqueue()).toBe(0);
    expect((await db.query(`select 1 from monitoring_jobs where listing_id = $1`, [idle.listingId])).rowCount).toBe(0);
    const claims = (await Promise.all([1, 2, 3].map((i) => db.query(`select * from private.claim_job($1, 60)`, [`w${i}`])))).flatMap((r) => r.rows);
    expect(claims).toHaveLength(1); // one at a time for this retailer
    expect(claims[0].listing_id).toBe(x.listingId); // the more popular product goes first
    await db.query(`update monitoring_jobs set status = 'cancelled'`);
    await db.query(`update retailer_access_policies set access = 'disabled' where retailer_id = $1`, [x.retailerId]);
    expect(await enqueue()).toBe(0);
    await db.query(`update retailer_access_policies set access = 'unreviewed', last_request_at = null where retailer_id = $1`, [x.retailerId]);
  });
  it("recovers a job from a crashed worker, then gives up", async () => {
    await db.query(`delete from monitoring_jobs`);
    const j = (await db.query(`insert into monitoring_jobs (kind, status, attempts, max_attempts, locked_until) values ('monitor', 'running', 1, 2, now() - interval '1 minute') returning id`)).rows[0].id;
    const st = async () => (await db.query(`select status from monitoring_jobs where id = $1`, [j])).rows[0].status;
    await db.query(`select private.recover_jobs()`); expect(await st()).toBe("queued");
    await db.query(`update monitoring_jobs set status = 'running', attempts = 2, locked_until = now() - interval '1 minute'`);
    await db.query(`select private.recover_jobs()`); expect(await st()).toBe("dead");
  });
});

describe("phone verification and consent", () => {
  it("verifies an Australian mobile and records consent", async () => {
    const u = await makeUser({ plan: "pro" });
    expect(msg(await u.client.rpc("set_consent", { p_purpose: "sms_alerts", p_granted: true, p_wording: "w" }))).toBe("phone_not_verified");
    expect(msg(await u.client.rpc("request_phone_code", { p_phone: "+15551234567" }))).toBe("bad_phone");
    const phone = `+614${String(Date.now()).slice(-8)}`;
    expect((await u.client.rpc("request_phone_code", { p_phone: phone })).error).toBeNull();
    const code = (await db.query(`select data->>'code' c from notification_deliveries where user_id = $1`, [u.id])).rows[0].c;
    expect(code).toMatch(/^\d{6}$/);
    expect((await u.client.rpc("confirm_phone_code", { p_code: code === "000000" ? "111111" : "000000" })).data).toBe(false);
    expect((await u.client.rpc("confirm_phone_code", { p_code: code })).data).toBe(true);
    expect((await u.client.rpc("set_consent", { p_purpose: "sms_alerts", p_granted: true, p_wording: "Send me SMS price alerts" })).error).toBeNull();
    expect((await u.client.rpc("export_my_data")).data.consents).toHaveLength(1);
  });
  it("locks after five wrong codes", async () => {
    const u = await makeUser(); const phone = `+614${String(Date.now() + 7).slice(-8)}`;
    await u.client.rpc("request_phone_code", { p_phone: phone });
    const code = (await db.query(`select data->>'code' c from notification_deliveries where user_id = $1`, [u.id])).rows[0].c;
    for (let i = 0; i < 5; i++) await u.client.rpc("confirm_phone_code", { p_code: "x" });
    expect((await u.client.rpc("confirm_phone_code", { p_code: code })).data).toBe(false);
  });
});

it("rejects unsafe preview addresses before queueing", async () => {
  const u = await makeUser({ trial: true });
  for (const p_url of ["file:///etc/passwd", "http://localhost/x", "https://user:pw@shop.com/x", "javascript:alert(1)"]) expect(msg(await u.client.rpc("request_preview", { p_url })), p_url).toBe("bad_url");
  expect((await anon().rpc("request_preview", { p_url: "https://a.com/x" })).error).toBeTruthy();
});
