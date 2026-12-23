import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { admin, anon, db, makeAdmin, makeListing, makeUser, watch } from "./helpers";

type U = Awaited<ReturnType<typeof makeUser>>;
const why = "Requested by phone";
const call = async (c: SupabaseClient, fn: string, args: object = {}) => { const { data, error } = await c.rpc(fn, args); if (error) throw new Error(error.message); return data; };
const one = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows[0];
const days = (n: number) => new Date(Date.now() + n * 864e5).toISOString();
let owner: U, support: U;
const access = (p_user: string, p_action: string, p_value: string | null = null, by = owner) => call(by.client, "admin_account_access", { p_user, p_action, p_value, p_reason: why });
const plan = async (u: U) => (await call(u.client, "my_entitlement")) as { source: string; plan: { code: string } } | null;
beforeAll(async () => { [owner, support] = await Promise.all([makeAdmin("super_admin"), makeAdmin("support")]) as [U, U]; });
afterAll(() => db.end());

describe("free use for the owner", () => {
  it("needs no plan, trial or payment, and passes the ordinary limits", async () => {
    expect(await plan(owner)).toMatchObject({ source: "owner", plan: { code: "owner" } });
    const stores = await Promise.all(Array.from({ length: 12 }, () => makeListing())); const m = await watch(owner.id, stores.map((s) => s.listingId), null, 15);
    expect((await one(`select interval_minutes as i from monitored_products where id = $1`, m)).i).toBe(15);
    for (let i = 0; i < 40; i++) await watch(owner.id, [stores[0]!.listingId]);
    expect(await one(`select count(*)::int as n from monitored_products where user_id = $1 and status = 'active'`, owner.id)).toEqual({ n: 41 });
  });
  it("belongs only to the super administrator, and ends with the role", async () => {
    expect(await plan(support)).toBeNull();
    const u = await makeAdmin("super_admin"); expect((await plan(u))?.source).toBe("owner");
    await db.query(`delete from user_roles where user_id = $1`, [u.id]); expect(await plan(u)).toBeNull();
  });
  it("stops for a suspended or ended account", async () => {
    const u = await makeAdmin("super_admin"); await db.query(`update profiles set status = 'suspended', status_reason = 'x' where id = $1`, [u.id]); expect(await plan(u)).toBeNull();
    await db.query(`update profiles set status = 'active', access_ends_at = now() - interval '1 minute' where id = $1`, [u.id]); expect(await plan(u)).toBeNull();
  });
  it("can't be bought, granted, edited, or seen on the plans page", async () => {
    const id = (await one(`select id from subscription_plans where code = 'owner'`)).id, c = await makeUser();
    for (const who of [anon(), c.client, owner.client]) expect((await who.from("subscription_plans").select("code").eq("code", "owner")).data ?? []).toEqual([]);
    expect(((await call(owner.client, "admin_plans")) as { code: string }[]).map((p) => p.code)).not.toContain("owner");
    await expect(call(owner.client, "admin_grant_plan", { p_user: c.id, p_plan: id, p_until: days(30), p_reason: why })).rejects.toThrow("owner_plan");
    await expect(db.query(`update subscription_plans set price_cents = 1 where id = $1`, [id])).rejects.toThrow("owner_plan");
    await expect(db.query(`delete from subscription_plans where id = $1`, [id])).rejects.toThrow("owner_plan");
  });
  it("stays out of subscriber, revenue and trial figures", async () => {
    const before = await call(owner.client, "admin_commercial_summary"); await makeAdmin("super_admin"); const after = await call(owner.client, "admin_commercial_summary");
    for (const k of ["mrr_cents", "subscribers", "granted", "trials_active", "cohort", "cohort_converted"]) expect(after[k], k).toBe(before[k]);
  });
  it("gets no trial reminders or trial ending", async () => {
    const [a, b] = await Promise.all([makeUser({ trial: true }), makeUser({ trial: true })]); await db.query(`insert into user_roles (user_id, role_code) values ($1, 'super_admin')`, [a!.id]);
    await db.query(`update trial_records set ends_at = now() - interval '1 hour' where user_id = any($1)`, [[a!.id, b!.id]]); await db.query(`select private.daily_maintenance()`);
    const told = async (u: U) => (await one(`select count(*)::int as n from notification_events where user_id = $1 and dedupe_key like 'trial_end:%'`, u.id)).n; expect([await told(a!), await told(b!)]).toEqual([0, 1]);
  });
});

describe("account access", () => {
  it("locks and unlocks sign-in", async () => {
    const u = await makeUser(); await access(u.id, "lock");
    expect((await anon().auth.signInWithPassword({ email: u.email, password: "correct-horse-9" })).error?.message).toMatch(/banned/i); expect((await u.client.auth.refreshSession()).error).toBeTruthy();
    expect(await call(owner.client, "admin_customer_access", { p_user: u.id })).toMatchObject({ locked: true, sessions: [] }); await expect(access(u.id, "lock")).rejects.toThrow("no_change");
    await access(u.id, "unlock"); expect((await anon().auth.signInWithPassword({ email: u.email, password: "correct-horse-9" })).error).toBeNull();
  });
  it("makes the person choose a new password without staff seeing one", async () => {
    const u = await makeUser(); await access(u.id, "new_password", null, support); const c = anon();
    const r = await c.auth.signInWithPassword({ email: u.email, password: "correct-horse-9" }); expect(r.data.user?.app_metadata.temporary_password).toBe(true);
    expect((await c.auth.updateUser({ password: "another-horse-10" })).error).toBeNull(); expect((await c.auth.getUser()).data.user?.app_metadata.temporary_password).toBeUndefined();
  });
  it("requires two-step sign-in and keeps the other marks", async () => {
    const u = await makeUser(); await access(u.id, "new_password"); await access(u.id, "require_two_step"); expect((await admin.auth.admin.getUserById(u.id)).data.user?.app_metadata).toMatchObject({ temporary_password: true, two_step_required: true, provider: "email" });
    await access(u.id, "stop_requiring_two_step"); const m = (await admin.auth.admin.getUserById(u.id)).data.user?.app_metadata; expect(m?.two_step_required).toBeUndefined(); expect(m?.temporary_password).toBe(true);
  });
  it("ends access on a date, blocks buying meanwhile, and gives it back when cleared", async () => {
    const u = await makeUser({ plan: "pro" }); await access(u.id, "end_date", days(5)); expect(await plan(u)).toMatchObject({ source: "subscription" }); expect(new Date((await call(u.client, "my_entitlement")).ends_at).getTime()).toBeLessThan(Date.now() + 6 * 864e5);
    await expect(db.query(`insert into billing_agreements select * from jsonb_populate_record(null::billing_agreements, jsonb_build_object('id', gen_random_uuid(), 'user_id', $1::text, 'plan_id', (select id from subscription_plans where code = 'pro')))`, [u.id])).rejects.toThrow("account_not_active");
    await db.query(`update profiles set access_ends_at = now() - interval '1 second' where id = $1`, [u.id]); expect(await plan(u)).toBeNull();
    await expect(access(u.id, "end_date", "yesterday-ish")).rejects.toThrow("bad_input"); await expect(access(u.id, "end_date", days(-3))).rejects.toThrow("bad_date"); await access(u.id, "end_date", ""); expect(await plan(u)).toBeTruthy();
    expect((await u.client.from("profiles").update({ access_ends_at: days(900) }).eq("id", u.id).select()).error).toBeTruthy();
  });
  it("sets an exact trial end and restarts an ended trial", async () => {
    const u = await makeUser({ trial: true }); await db.query(`update trial_records set status = 'expired', ends_at = now() - interval '1 day' where user_id = $1`, [u.id]); await access(u.id, "trial_end", days(3), support); expect(await plan(u)).toMatchObject({ source: "trial" });
    await expect(access((await makeUser()).id, "trial_end", days(3))).rejects.toThrow("no_trial");
  });
  it("changes an email address, and the new one signs in", async () => {
    const u = await makeUser(), next = `new-${u.email}`; await expect(access(u.id, "change_email", owner.email)).rejects.toThrow("email_taken"); await expect(access(u.id, "change_email", "nope")).rejects.toThrow("bad_email"); await access(u.id, "change_email", ` ${next.toUpperCase()} `);
    expect((await anon().auth.signInWithPassword({ email: next, password: "correct-horse-9" })).error).toBeNull(); expect((await anon().auth.signInWithPassword({ email: u.email, password: "correct-horse-9" })).error).toBeTruthy();
    const log = await one(`select before, after from administrator_audit_logs where action = 'customer.change_email' and target_id = $1`, u.id); expect(JSON.stringify(log)).not.toContain(u.email);
  });
  it("confirms an address and changes a name", async () => {
    const u = await makeUser({ confirmed: false }); await access(u.id, "confirm_email"); expect((await anon().auth.signInWithPassword({ email: u.email, password: "correct-horse-9" })).error).toBeNull(); await access(u.id, "rename", "Alex New", support); expect((await one(`select display_name from profiles where id = $1`, u.id)).display_name).toBe("Alex New");
  });
  it("never lets anyone lock, end or delete themselves or an administrator by mistake", async () => {
    for (const a of ["lock", "new_password", "end_date", "change_email"]) await expect(access(owner.id, a, days(5)), a).rejects.toThrow("own_account");
    await expect(call(owner.client, "admin_delete_customer", { p_user: owner.id, p_email: owner.email, p_reason: why })).rejects.toThrow("own_account");
    await expect(call(owner.client, "admin_revoke_role", { p_user: owner.id, p_role: "super_admin", p_reason: why })).rejects.toThrow();
    await expect(access(support.id, "end_date", days(5))).rejects.toThrow("administrator_account"); await expect(access(owner.id, "new_password", null, support)).rejects.toThrow("administrator_protected");
    await expect(call(owner.client, "admin_delete_customer", { p_user: support.id, p_email: support.email, p_reason: why })).rejects.toThrow("administrator_account");
  });
  it("deletes an account only when its address is typed and nothing is still billing", async () => {
    const u = await makeUser({ plan: "pro" }), del = (e: string) => call(owner.client, "admin_delete_customer", { p_user: u.id, p_email: e, p_reason: why }); await watch(u.id, [(await makeListing()).listingId]);
    await expect(del("wrong@example.test")).rejects.toThrow("email_mismatch"); await db.query(`update subscriptions set source = 'provider', provider_subscription_id = $2 where user_id = $1`, [u.id, `sub_${u.id}`]); await expect(del(u.email)).rejects.toThrow("cancel_plan_first");
    await db.query(`update subscriptions set status = 'cancelled' where user_id = $1`, [u.id]); await del(u.email); expect((await one(`select count(*)::int as n from auth.users where id = $1`, u.id)).n).toBe(0); expect((await one(`select reason from administrator_audit_logs where action = 'customer.delete' and target_id = $1`, u.id)).reason).toBe(why);
  });
  it("pauses, resumes and removes a tracked product", async () => {
    const u = await makeUser({ plan: "pro" }), m = await watch(u.id, [(await makeListing()).listingId]), t = (p_action: string) => call(support.client, "admin_tracked_product", { p_id: m, p_action, p_reason: why });
    await t("pause"); await expect(t("pause")).rejects.toThrow("no_change"); await t("resume"); expect((await one(`select status from monitored_products where id = $1`, m)).status).toBe("active"); await t("remove"); expect(await one(`select 1 as x from monitored_products where id = $1`, m)).toBeUndefined();
  });
  it("lists sessions and sign-ins", async () => {
    const u = await makeUser(), x = await call(support.client, "admin_customer_access", { p_user: u.id }); expect(x.sessions).toHaveLength(1); expect(x.sign_ins.map((s: { action: string }) => s.action)).toContain("login");
    const all = await call(owner.client, "admin_sign_ins"); expect(all.total).toBeGreaterThan(0); expect(JSON.stringify(all)).not.toContain(u.email);
  });
});

describe("adding people", () => {
  const add = (o: object = {}, by = owner) => call(by.client, "admin_create_user", { p_email: `made${Date.now()}x${Math.round(Math.random() * 1e6)}@example.test`, p_name: "Made Byhand", p_password: "given-horse-11", p_must_change: true, p_access: "none", p_plan: null, p_until: null, p_days: null, p_reason: why, ...o }) as Promise<string>;
  const signIn = async (uid: string, password = "given-horse-11") => { const email = (await one(`select email from auth.users where id = $1`, uid)).email, client = anon(), r = await client.auth.signInWithPassword({ email, password }); if (r.error) throw r.error; return { id: uid, email, client, user: r.data.user! }; };
  it("makes an account that signs in with the given password and is asked to change it", async () => {
    const u = await signIn(await add()); expect(u.user.app_metadata).toMatchObject({ temporary_password: true, provider: "email" }); expect(await plan(u)).toBeNull(); expect(await call(u.client, "legal_to_accept")).not.toEqual([]);
    expect((await u.client.auth.updateUser({ password: "chosen-horse-12" })).error).toBeNull(); expect((await signIn(u.id, "chosen-horse-12")).user.app_metadata.temporary_password).toBeUndefined();
    expect((await admin.auth.admin.getUserById(u.id)).data.user?.identities).toHaveLength(1); const log = JSON.stringify((await db.query(`select * from administrator_audit_logs where target_id = $1`, [u.id])).rows); expect(log).toContain("customer.create"); expect(log).not.toContain("given-horse"); expect(log).not.toContain(u.email);
    expect((await signIn(await add({ p_must_change: false }))).user.app_metadata.temporary_password).toBeUndefined();
  });
  it("gives a plan, a trial or an exemption, or nothing at all when one is refused", async () => {
    const pro = (await one(`select id from subscription_plans where code = 'pro'`)).id; expect(await plan(await signIn(await add({ p_access: "plan", p_plan: pro, p_until: days(30) })))).toMatchObject({ source: "subscription", plan: { code: "pro" } });
    expect(await plan(await signIn(await add({ p_access: "trial", p_days: 14 })))).toMatchObject({ source: "trial" });
    const free = await signIn(await add({ p_access: "exempt" })); expect(await plan(free)).toMatchObject({ source: "exempt", plan: { code: "owner" } }); expect(await call(free.client, "admin_me")).toBeNull(); await expect(call(free.client, "admin_customers")).rejects.toThrow("forbidden");
    expect((await free.client.from("profiles").update({ plan_exempt: true }).eq("id", free.id).select()).error).toBeTruthy();
    const email = `half${Date.now()}@example.test`; await expect(add({ p_email: email, p_access: "plan", p_plan: pro, p_until: days(-1) })).rejects.toThrow("bad_date"); expect(await one(`select 1 as x from auth.users where email = $1`, email)).toBeUndefined();
  });
  it("refuses a used address, a bad address and a short password", async () => {
    await expect(add({ p_email: owner.email.toUpperCase() })).rejects.toThrow("email_taken"); await expect(add({ p_email: "nope" })).rejects.toThrow("bad_email"); await expect(add({ p_password: "short" })).rejects.toThrow("bad_password"); await expect(add({ p_password: "é".repeat(40) })).rejects.toThrow("bad_password");
  });
  it("ends an exemption, and pauses what the person's own plan has no room for", async () => {
    const u = await makeUser({ plan: "basic" }), ex = (p_exempt: boolean) => call(owner.client, "admin_set_plan_exemption", { p_user: u.id, p_exempt, p_reason: why }), max = (await one(`select max_products as m from subscription_plans where code = 'basic'`)).m, l = await makeListing();
    await ex(true); for (let i = 0; i < max + 2; i++) await watch(u.id, [l.listingId]); await ex(false); expect((await one(`select count(*)::int as n from monitored_products where user_id = $1 and status = 'active'`, u.id)).n).toBe(max); await expect(ex(false)).rejects.toThrow("no_change");
  });
  it("sets a password for someone who already has an account", async () => {
    const u = await makeUser(), set = (p_password: string, p_must_change: boolean, id = u.id, by = owner) => call(by.client, "admin_set_password", { p_user: id, p_password, p_must_change, p_reason: why });
    await set("support-set-12", true); await expect(signIn(u.id, "correct-horse-9")).rejects.toThrow(); expect((await signIn(u.id, "support-set-12")).user.app_metadata.temporary_password).toBe(true); await set("support-set-13", false); expect((await signIn(u.id, "support-set-13")).user.app_metadata.temporary_password).toBeUndefined();
    await expect(set("support-set-14", true, owner.id)).rejects.toThrow("own_account"); await expect(set("support-set-14", true, u.id, support)).rejects.toThrow("forbidden");
  });
});

describe("logs", () => {
  it("takes personal details and keys out of saved errors", async () => {
    const { error } = await admin.from("app_logs").insert({ source: "website", level: "error", message: "Failed for jo@example.com at https://x.test/reset?token=abc123 key sb_secret_abcdefghijklmnop phone +61 412 345 678", detail: { stack: "mail kim@example.com", key: "whsec_abcdefghijklmnop" } }); expect(error).toBeNull();
    const r = await one(`select message, detail from app_logs order by id desc limit 1`), t = JSON.stringify(r); for (const x of ["jo@", "kim@", "abc123", "abcdefghijklmnop", "412 345"]) expect(t).not.toContain(x); expect(r.message).toContain("Failed for [email]");
    expect((await owner.client.from("app_logs").select("id").limit(1)).data).toHaveLength(1);
    for (const c of [support.client, (await makeUser()).client]) for (const tb of ["app_logs", "app_releases", "database_changes"]) expect((await c.from(tb).select("*").limit(1)).data ?? [], tb).toEqual([]);
    expect((await owner.client.from("app_logs").insert({ source: "website", level: "error", message: "x" })).error).toBeTruthy();
  });
  it("stops a flood of errors", async () => {
    await db.query(`delete from app_logs where message = 'flood'`); // From an earlier run on the same database.
    await admin.from("app_logs").insert(Array.from({ length: 150 }, () => ({ source: "tracker", level: "warn", message: "flood" }))); expect((await one(`select count(*)::int as n from app_logs where message = 'flood'`)).n).toBeLessThanOrEqual(100);
  });
  it("records who changed what, without personal values, and can't be edited", async () => {
    const u = await makeUser(); await u.client.from("profiles").update({ display_name: "Very Private" }).eq("id", u.id); const r = await one(`select id, changes, actor_id, operation from database_changes where table_name = 'profiles' and row_id = $1 order by id desc limit 1`, u.id);
    expect(r).toMatchObject({ changes: { display_name: "hidden" }, actor_id: u.id, operation: "update" }); expect((await owner.client.from("database_changes").delete().eq("id", r.id).select()).data ?? []).toEqual([]);
    expect((await admin.from("database_changes").delete().eq("id", r.id).select()).data ?? []).toEqual([]);
  });
  it("shows database activity without values", async () => { const d = await call(owner.client, "admin_database_activity"); expect(d.tables.length).toBeGreaterThan(5); expect(Array.isArray(d.slow)).toBe(true); expect(d.connections.length).toBeGreaterThan(0); });
  it("groups price retrieval errors and says which were read since", async () => {
    const l = await makeListing({ retailer: "Bing Lee" }), job = (e: string, ago: string) => db.query(`insert into monitoring_jobs (kind, listing_id, retailer_id, status, attempts, last_error, finished_at) values ('monitor', $1, $2, 'dead', 3, $3, now() - $4::interval)`, [l.listingId, l.retailerId, e, ago]);
    await job("timeout: slow", "2 hours"); await db.query(`update product_listings set last_confirmed_at = now() - interval '1 hour' where id = $1`, [l.listingId]); await job("no_price", "1 minute");
    const r = await call(owner.client, "admin_price_errors", { p_retailer: l.retailerId }), mine = r.rows.filter((x: { listing_id: string }) => x.listing_id === l.listingId); expect(mine.map((x: { reason: string; recovered: boolean }) => [x.reason, x.recovered])).toEqual([["no_price", false], ["timeout", true]]);
    expect(r.by_store.find((s: { id: string }) => s.id === l.retailerId).n).toBeGreaterThanOrEqual(2); expect((await call(owner.client, "admin_price_errors", { p_retailer: l.retailerId, p_reason: "timeout" })).rows.every((x: { reason: string }) => x.reason === "timeout")).toBe(true);
  });
  it("searches only what the role covers", async () => {
    const u = await makeUser(), name = `Searchable ${Date.now()}`; await makeListing({ name }); await db.query(`update profiles set display_name = $2 where id = $1`, [u.id, name]);
    const kinds = async (x: U) => ((await call(x.client, "admin_search", { p_query: name })) as { kind: string }[]).map((r) => r.kind).sort(); expect(await kinds(owner)).toEqual(["Customer", "Product"]); expect(await kinds(support)).toEqual(["Customer"]); expect(await call(owner.client, "admin_search", { p_query: "a" })).toEqual([]);
  });
});
