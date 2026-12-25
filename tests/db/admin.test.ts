import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { anon, db, makeAdmin, makeListing, makeUser, watch } from "./helpers";

type U = Awaited<ReturnType<typeof makeUser>>;
const why = "Requested by phone";
const call = async (c: SupabaseClient, fn: string, args: object = {}) => { const { data, error } = await c.rpc(fn, args); if (error) throw new Error(error.message); return data; };
const one = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows[0];
const audited = async (action: string, target: string) => (await db.query(`select * from administrator_audit_logs where action = $1 and target_id = $2 order by id desc`, [action, target])).rows;

let owner: U, support: U, billing: U, ops: U, tech: U, auditor: U;
beforeAll(async () => { [owner, support, billing, ops, tech, auditor] = await Promise.all(["super_admin", "support", "billing_admin", "operations_admin", "technical_admin", "auditor"].map(makeAdmin)) as [U, U, U, U, U, U]; });
afterAll(() => db.end());

const ID = "00000000-0000-4000-8000-000000000000";
const START = { legal_name: "Placeholder Business Name", abn: "00000000000", address: "1 Placeholder Street, Sampletown NSW 0000", state: "New South Wales", contact_email: "contact@example.com", gst_registered: false };
/** Passes every check. The number is the one the tax office publishes for itself, so it is real but nobody's secret. */
const REAL = { legal_name: "Test Trading", abn: "51824753556", address: "2 Test Road, Testville 3000", state: "Victoria", contact_email: "hello@business.test.au", gst_registered: false };
const planJson = (o: object = {}) => ({ code: `p${Date.now()}`, name: "Test", price_cents: 700, max_products: 5, max_listings_per_product: 2, min_interval_minutes: 720, sms_per_month: 0, history_days: 30, features: ["comparison"], is_public: false, ...o });
/** Every function that changes something, with the only roles that may call it. */
const WRITES: [string, object, string[]][] = [
  ["admin_set_account_status", { p_user: ID, p_status: "suspended", p_reason: why }, ["support"]], ["admin_reset_access", { p_user: ID, p_action: "sign_out", p_reason: why }, ["support"]], ["admin_reset_access", { p_user: ID, p_action: "remove_two_step", p_reason: why }, []],
  ["admin_trial", { p_user: ID, p_action: "extend", p_days: 5, p_reason: why }, ["support"]], ["admin_grant_plan", { p_user: ID, p_plan: ID, p_until: "2027-01-01", p_reason: why }, ["billing"]], ["admin_end_grant", { p_user: ID, p_reason: why }, ["billing"]],
  ["admin_update_support", { p_id: ID, p_status: "open", p_take: false, p_answer: "" }, ["support"]], ["admin_save_plan", { p_id: ID, p: planJson(), p_reason: why }, ["billing"]], ["admin_create_coupon", { p: { code: "!" }, p_reason: why }, ["billing"]], ["admin_set_coupon_active", { p_id: ID, p_active: false, p_reason: why }, ["billing"]],
  ["admin_request_refund", { p_invoice: ID, p_cents: 1, p_reason: why }, ["billing"]], ["admin_request_cancel", { p_subscription: ID, p_at_period_end: true, p_reason: why }, ["billing"]], ["admin_update_retailer", { p_id: ID, p: {}, p_reason: why }, ["ops"]], ["admin_retry_job", { p_job: ID, p_reason: why }, ["ops"]],
  ["admin_retry_failed", { p_retailer: ID, p_reason: why }, ["ops"]], ["admin_cancel_job", { p_job: ID, p_reason: why }, ["ops"]], ["admin_review_price", { p_observation: ID, p_decision: "approve", p_reason: why }, ["ops"]], ["admin_resolve_match", { p_listing: ID, p_review: null, p_decision: "keep", p_product: null, p_reason: why }, ["ops"]],
  ["admin_update_product", { p_id: ID, p: { name: "xx" }, p_reason: why }, ["ops"]], ["admin_retry_delivery", { p_id: ID, p_reason: why }, ["ops"]], ["admin_set_setting", { p_key: "maintenance_mode", p_value: false, p_reason: why }, ["tech"]], ["admin_set_setting", { p_key: "trial_days", p_value: 30, p_reason: why }, ["tech", "billing"]],
  ["admin_set_setting", { p_key: "payment_grace_days", p_value: 7, p_reason: why }, ["tech", "billing"]], ["admin_set_setting", { p_key: "max_concurrent_jobs", p_value: 10, p_reason: why }, ["tech", "ops"]], ["admin_set_flag", { p_key: "none", p_enabled: true, p_reason: why }, ["tech"]], ["admin_grant_role", { p_email: "nobody@example.test", p_role: "support", p_reason: why }, []], ["admin_revoke_role", { p_user: ID, p_role: "support", p_reason: why }, []],
  ["admin_publish_legal", { p_kind: "terms", p_version: "!", p_lawyer: "A Lawyer", p_reason: why }, ["tech"]], ["admin_save_incident", { p_id: ID, p: {}, p_reason: why }, ["tech"]], ["admin_record_backup_check", { p_note: "" }, ["tech"]], ["admin_save_business", { p: {}, p_reason: why }, ["tech"]],
  ...["new_password", "end_date", "trial_end", "rename"].map((a): [string, object, string[]] => ["admin_account_access", { p_user: ID, p_action: a, p_value: "", p_reason: why }, ["support"]]), ...["lock", "unlock", "require_two_step", "stop_requiring_two_step", "confirm_email", "change_email"].map((a): [string, object, string[]] => ["admin_account_access", { p_user: ID, p_action: a, p_value: "", p_reason: why }, []]),
  ["admin_set_plan_exemption", { p_user: ID, p_exempt: true, p_reason: why }, ["billing"]], ["admin_set_password", { p_user: ID, p_password: "", p_must_change: true, p_reason: why }, []], ["admin_create_user", { p_email: "", p_name: "", p_password: "", p_must_change: true, p_access: "none", p_plan: null, p_until: null, p_days: null, p_reason: why }, []],
  ["admin_add_supplier", { p_name: "x", p_basis: "", p_stores: [], p_reason: why }, ["ops"]], ["admin_supplier", { p_id: ID, p_action: "live", p_stores: null, p_reason: why }, ["ops"]], ["admin_supplier_address", { p_id: ID, p_url: "", p_reason: why }, ["ops"]], ["admin_supplier_practice", { p_id: ID, p_reason: why }, ["ops"]],
  ["admin_set_search_setting", { p_key: "research_hours", p_value: 1, p_reason: why }, ["ops", "tech"]],
  ["admin_view_as", { p_user: ID, p_reason: why }, []], ["admin_stop_viewing", {}, []],
  ["admin_delete_customer", { p_user: ID, p_email: "", p_reason: why }, []], ["admin_tracked_product", { p_id: ID, p_action: "pause", p_reason: why }, ["support"]],
  ["admin_start_diagnosis", { p_url: "", p_listing: null, p_visible: null, p_reason: why }, ["ops"]], ["admin_attach_visit", { p_id: ID, p_visit: null }, ["ops"]], ["admin_diagnosis_rules", { p_id: ID, p_reason: why }, ["ops"]],
  ["admin_review_task", { p_id: ID, p_action: "resolve", p_reason: why }, ["ops"]], ["admin_open_browser", { p_retailer: ID, p_url: "https://x.example", p_listing: null, p_task: null, p_reason: why }, ["ops"]], ["admin_browser_action", { p_session: ID, p_kind: "look" }, ["ops"]], ["admin_browser_session", { p_id: ID }, ["ops"]],
  ["admin_store_switch", { p_id: ID, p_on: false, p_reason: why }, ["ops"]], ["admin_set_source", { p_retailer: ID, p_method: "page", p_on: false, p_reason: why }, ["ops"]], ["admin_save_data_source", { p_id: ID, p: {}, p_reason: why }, ["ops"]], ["admin_record_access", { p_retailer: ID, p_recurring: "none", p_note: "", p_reason: why }, ["ops"]],
  ["admin_record_observation", { p_listing: ID, p_cents: 100, p_stock: null, p_seen_at: null, p_via: "phone", p_reference: "", p_same_product: true, p_reason: why }, ["ops"]],
  ["admin_record_price", { p_listing: ID, p_cents: 100, p_stock: null, p_reason: why }, ["ops"]], ["admin_confirm_page", { p_session: ID, p_cents: 100, p_record: false, p_rule: false, p_reason: why }, ["ops"]], ["admin_start_discovery", { p_url: "", p_domain: "", p_reason: why }, ["ops"]], ["admin_adapter_version", { p_id: ID, p_action: "activate", p_urls: null, p_reason: why }, ["ops"]],
  ["admin_rollback_adapter", { p_retailer: ID, p_reason: why }, ["ops"]], ["admin_save_profile", { p_code: "none", p_minutes: 60, p_reason: why }, ["ops"]], ["admin_save_promotion", { p_id: ID, p_name: null, p_retailer: null, p_starts: null, p_ends: null, p_reason: why }, ["ops"]], ["admin_browser_setting", { p_key: "none", p_value: 1, p_reason: why }, ["ops"]],
];
const READS: [string, object, string[]][] = [
  ["admin_customers", {}, ["support", "billing", "auditor"]], ["admin_customer", { p_user: ID }, ["support", "billing", "auditor"]], ["admin_commercial_summary", {}, ["billing", "auditor"]], ["admin_export_invoices", { p_from: "2026-01-01", p_to: "2026-02-01" }, ["billing", "auditor"]], ["admin_plans", {}, ["support", "billing", "auditor"]],  ["admin_billing_settings", {}, ["billing", "auditor"]],
  ["admin_extraction_summary", {}, ["ops", "tech", "auditor"]], ["admin_retailers", {}, ["ops", "tech", "auditor"]], ["admin_history_summary", {}, ["ops", "tech", "auditor"]], ["admin_notifications", {}, ["ops", "tech", "auditor"]], ["admin_system_health", {}, ["ops", "tech", "auditor"]],
  ["admin_team", {}, ["tech", "auditor"]], ["admin_export_audit", { p_from: "2026-01-01", p_to: "2026-02-01" }, ["tech", "auditor"]], ["admin_legal_summary", {}, ["ops", "tech", "auditor"]],
  ["admin_customer_access", { p_user: ID }, ["support", "billing", "auditor"]], ["admin_sign_ins", {}, ["tech", "auditor"]], ["admin_database_activity", {}, ["ops", "tech", "auditor"]], ["admin_price_errors", {}, ["ops", "tech", "auditor"]], ["admin_search", { p_query: "zz" }, ["support", "billing", "ops", "tech", "auditor"]],
  ["admin_suppliers", {}, ["ops", "tech", "auditor"]], ["admin_supplier_asks", {}, ["ops", "tech", "auditor"]], ["admin_compatibility", {}, ["ops", "tech", "auditor"]], ["admin_diagnoses", {}, ["ops", "tech", "auditor"]], ["admin_browser_overview", {}, ["ops", "tech", "auditor"]], ["admin_store_intelligence", {}, ["ops", "tech", "auditor"]], ["admin_review_tasks", {}, ["ops", "tech", "auditor"]], ["admin_shot", { p_kind: "reading", p_id: ID }, ["ops", "tech", "auditor"]], ["admin_browser_diagnostics", {}, ["ops", "tech", "auditor"]], ["admin_schedule_summary", {}, ["ops", "tech", "auditor"]],
];

describe("permissions", () => {
  it("lists every administrator function in these tests", async () => {
    const { rows } = await db.query(`select distinct proname from pg_proc p join pg_namespace n on n.oid = pronamespace where nspname = 'public' and proname like 'admin\\_%'`);
    expect(rows.map((r) => r.proname).sort()).toEqual([...new Set([...WRITES, ...READS].map((x) => x[0])), "admin_me"].sort());
  });
  it.each([...WRITES, ...READS])("%s %o is limited to its roles", async (fn, args, allowed) => {
    const people: Record<string, U> = { support, billing, ops, tech, auditor, owner };
    for (const [name, u] of Object.entries(people)) {
      const m = (await u.client.rpc(fn, args)).error?.message;
      if (name === "owner" || allowed.includes(name)) expect(m, name).not.toBe("forbidden"); else expect(m, name).toBe("forbidden");
    }
    const customer = await makeUser({ trial: true });
    expect((await customer.client.rpc(fn, args)).error?.message).toBe("forbidden");
    expect((await anon().rpc(fn, args)).error).toBeTruthy();
  });
  it("lets each administrator choose two-step sign-in, unless the owner requires it", async () => {
    const u = await makeUser(); await db.query(`insert into user_roles (user_id, role_code) values ($1, 'super_admin')`, [u.id]);
    expect(await call(u.client, "admin_me")).toMatchObject({ needs_second_step: false }); expect((await call(u.client, "admin_customers")).total).toBeGreaterThan(0);
    // Whoever has turned it on can't get past it with a password alone.
    const c = anon(); await c.auth.signInWithPassword({ email: owner.email, password: "correct-horse-9" }); await expect(call(c, "admin_customers")).rejects.toThrow("second_step_required");
    await call(owner.client, "admin_set_setting", { p_key: "admin_requires_mfa", p_value: true, p_reason: why });
    try {
    expect(await call(u.client, "admin_me")).toEqual({ roles: ["Super Administrator"], permissions: [], needs_second_step: true }); await expect(call(u.client, "admin_customers")).rejects.toThrow("forbidden");
    } finally { await call(owner.client, "admin_set_setting", { p_key: "admin_requires_mfa", p_value: false, p_reason: why }); }
    expect((await audited("administrator.two_step", owner.id))[0].after).toEqual({ on: true });
    expect((await makeUser().then((c) => c.client.rpc("admin_me"))).data).toBeNull();
  });
  it("no longer lets an administrator read personal tables without a record", async () => {
    const c = await makeUser({ plan: "pro" }); await watch(c.id, [(await makeListing()).listingId]);
    for (const t of ["profiles", "monitored_products", "alerts", "privacy_consents", "notification_events", "notification_preferences", "terms_acceptances"]) expect((await owner.client.from(t).select("*").eq(t === "profiles" ? "id" : "user_id", c.id)).data, t).toEqual([]);
    const v = await call(support.client, "admin_customer", { p_user: c.id }); expect(v.email).toBe(c.email); expect(v.products).toHaveLength(1); expect(v.invoices).toBeNull();
    const seen = await audited("customer.view", c.id); expect(seen).toHaveLength(1); expect(seen[0].actor_id).toBe(support.id);
  });
});

describe("customers", () => {
  it("search hides addresses and records the search but not its text", async () => {
    const c = await makeUser(); const r = await call(support.client, "admin_customers", { p_query: c.email });
    expect(r.total).toBe(1); expect(r.rows[0].email).toBe("t•••@example.test");
    const a = await one(`select * from administrator_audit_logs where action = 'customer.search' and actor_id = $1 order by id desc limit 1`, support.id); expect(JSON.stringify(a)).not.toContain(c.email);
  });
  it("suspends and reinstates, which stops and restores entitlement", async () => {
    const c = await makeUser({ plan: "pro" }); const has = async () => (await one(`select private.is_entitled($1) as ok`, c.id)).ok;
    await expect(call(support.client, "admin_set_account_status", { p_user: c.id, p_status: "suspended", p_reason: " " })).rejects.toThrow("reason_required"); expect(await has()).toBe(true);
    await call(support.client, "admin_set_account_status", { p_user: c.id, p_status: "suspended", p_reason: why }); expect(await has()).toBe(false);
    await call(support.client, "admin_set_account_status", { p_user: c.id, p_status: "active", p_reason: why }); expect(await has()).toBe(true);
    expect((await audited("customer.suspend", c.id))[0]).toMatchObject({ actor_id: support.id, reason: why, before: { status: "active" }, after: { status: "suspended" } });
    expect((await db.query(`select 1 from notification_events where user_id = $1 and category = 'service'`, [c.id])).rowCount).toBe(2);
  });
  it("protects administrators and the person acting", async () => {
    await expect(call(support.client, "admin_set_account_status", { p_user: owner.id, p_status: "suspended", p_reason: why })).rejects.toThrow("administrator_protected");
    await expect(call(support.client, "admin_reset_access", { p_user: owner.id, p_action: "password_link", p_reason: why })).rejects.toThrow("administrator_protected");
    await expect(call(owner.client, "admin_set_account_status", { p_user: owner.id, p_status: "suspended", p_reason: why })).rejects.toThrow("own_account");
    await expect(call(support.client, "admin_trial", { p_user: support.id, p_action: "grant", p_days: 300, p_reason: why })).rejects.toThrow("own_account");
  });
  it("resets access without exposing a password", async () => {
    const c = await makeUser(); expect(await call(support.client, "admin_reset_access", { p_user: c.id, p_action: "password_link", p_reason: why })).toBe(c.email);
    await call(support.client, "admin_reset_access", { p_user: c.id, p_action: "sign_out", p_reason: why }); expect((await c.client.auth.refreshSession()).error).toBeTruthy();
    const f = await makeAdmin("support"); await db.query(`delete from user_roles where user_id = $1`, [f.id]);
    await call(owner.client, "admin_reset_access", { p_user: f.id, p_action: "remove_two_step", p_reason: why }); expect((await db.query(`select 1 from auth.mfa_factors where user_id = $1`, [f.id])).rowCount).toBe(0);
    expect(await audited("customer.remove_two_step", f.id)).toHaveLength(1);
  });
  it("grants, extends, suspends, resumes and revokes a trial", async () => {
    const c = await makeUser(); const t = (p_action: string, p_days: number | null = null) => call(support.client, "admin_trial", { p_user: c.id, p_action, p_days, p_reason: why });
    const row = () => one(`select status, round(extract(epoch from ends_at - now()) / 86400)::int as days from trial_records where user_id = $1`, c.id);
    await t("grant", 30); expect(await row()).toEqual({ status: "active", days: 30 }); await expect(t("grant", 30)).rejects.toThrow("trial_exists");
    await t("extend", 10); expect(await row()).toEqual({ status: "active", days: 40 }); await t("suspend"); expect((await row()).status).toBe("suspended"); await t("resume"); expect((await row()).status).toBe("active");
    await t("revoke"); await expect(t("extend", 5)).rejects.toThrow("trial_revoked"); await expect(t("extend", 9999)).rejects.toThrow("bad_days"); expect(await audited("trial.extend", c.id)).toHaveLength(1);
    await db.query(`update trial_records set status = 'expired', ends_at = now() - interval '9 days' where user_id = $1`, [c.id]); await t("extend", 7); expect(await row()).toEqual({ status: "active", days: 7 });
  });
  it("does not take a trial from another live account with the same address", async () => {
    const n = Date.now(); await makeUser({ trial: true, email: `ab${n}@gmail.com` }); const b = await makeUser({ email: `ab${n}+x@gmail.com` });
    await expect(call(support.client, "admin_trial", { p_user: b.id, p_action: "grant", p_days: 30, p_reason: why })).rejects.toThrow("trial_other_account");
  });
  it("grants a plan, changes it, ends it, and never touches a paid one", async () => {
    const c = await makeUser(); const plans = Object.fromEntries((await db.query(`select code, id from subscription_plans`)).rows.map((p) => [p.code, p.id])); const until = new Date(Date.now() + 40 * 864e5).toISOString();
    const grant = (plan: string, u = c.id) => call(billing.client, "admin_grant_plan", { p_user: u, p_plan: plans[plan], p_until: until, p_reason: why });
    await grant("pro"); await grant("premium"); expect((await call(c.client, "my_entitlement")).plan.code).toBe("premium"); await expect(grant("trial")).rejects.toThrow("not_found");
    await call(billing.client, "admin_end_grant", { p_user: c.id, p_reason: why }); expect(await call(c.client, "my_entitlement")).toBeNull();
    const paid = await makeUser({ plan: "pro" }); await db.query(`update subscriptions set source = 'provider' where user_id = $1`, [paid.id]);
    await expect(grant("premium", paid.id)).rejects.toThrow("has_paid_plan"); await expect(call(billing.client, "admin_end_grant", { p_user: paid.id, p_reason: why })).rejects.toThrow("no_grant");
  });
  it("answers a complaint and tells the customer", async () => {
    const c = await makeUser(); const id = (await one(`insert into support_requests (user_id, category, subject, message) values ($1, 'complaint', 'Wrong price', 'It was wrong') returning id`, c.id)).id;
    await expect(call(support.client, "admin_update_support", { p_id: id, p_status: "resolved", p_take: true, p_answer: "" })).rejects.toThrow("answer_required");
    await call(support.client, "admin_update_support", { p_id: id, p_status: "resolved", p_take: true, p_answer: "We removed that reading." });
    expect((await c.client.from("support_requests").select("status,resolution").eq("id", id).single()).data).toEqual({ status: "resolved", resolution: "We removed that reading." });
    expect((await one(`select d.channel from notification_events e join notification_deliveries d on d.event_id = e.id where e.user_id = $1`, c.id)).channel).toBe("email");
    expect(JSON.stringify(await audited("support.update", id))).not.toContain("removed that reading");
  });
});

describe("commercial", () => {
  it("creates and changes a plan with a before and after record", async () => {
    const p = planJson(); const id = await call(billing.client, "admin_save_plan", { p_id: null, p, p_reason: why });
    await call(billing.client, "admin_save_plan", { p_id: id, p: { ...p, price_cents: 900, max_products: 7 }, p_reason: why }); const a = (await audited("plan.update", id))[0]; expect([a.before.price_cents, a.after.price_cents, a.after.max_products]).toEqual([700, 900, 7]);
    for (const bad of [{ price_cents: -5 }, { price_cents: 10 }, { max_products: null }, { features: ["root"] }, { min_interval_minutes: 1 }, { name: " " }]) await expect(call(billing.client, "admin_save_plan", { p_id: id, p: { ...p, ...bad }, p_reason: why }), JSON.stringify(bad)).rejects.toThrow("bad_input");
    await expect(call(billing.client, "admin_save_plan", { p_id: null, p, p_reason: why })).rejects.toThrow("code_taken");
    const trial = (await one(`select id from subscription_plans where is_trial`)).id; await expect(call(billing.client, "admin_save_plan", { p_id: trial, p: { ...p, is_public: true }, p_reason: why })).rejects.toThrow("trial_plan_is_free");
    await db.query(`delete from subscription_plans where id = $1`, [id]);
  });
  it("creates and stops a coupon", async () => {
    const code = `SAVE${Date.now()}`; const id = await call(billing.client, "admin_create_coupon", { p: { code, percent_off: 20, duration_months: 3 }, p_reason: why });
    await expect(call(billing.client, "admin_create_coupon", { p: { code: `${code}B`, percent_off: 20, amount_off_cents: 100 }, p_reason: why })).rejects.toThrow("bad_input"); await call(billing.client, "admin_set_coupon_active", { p_id: id, p_active: false, p_reason: why });
    expect((await one(`select active from coupons where id = $1`, id)).active).toBe(false); expect(await audited("coupon.disable", id)).toHaveLength(1);
  });
  it("limits a refund, leaves the invoice for the provider to update, and repeats safely", async () => {
    const c = await makeUser(); const id = (await one(`insert into invoices (user_id, provider, provider_invoice_id, status, total_cents, gst_cents, refunded_cents, issued_at, paid_at) values ($1, 'stripe', $2, 'partially_refunded', 999, 91, 100, now(), now()) returning id`, c.id, `in_${c.id}`)).id;
    const ask = (p_cents: number) => call(billing.client, "admin_request_refund", { p_invoice: id, p_cents, p_reason: why });
    await expect(ask(900)).rejects.toThrow("refund_too_large"); await expect(ask(0)).rejects.toThrow("refund_too_large"); expect(await ask(899)).toBe(await ask(899)); expect((await one(`select status, refunded_cents from invoices where id = $1`, id))).toEqual({ status: "partially_refunded", refunded_cents: 100 });
    const s = await call(billing.client, "admin_commercial_summary"); expect(s.months).toHaveLength(12); expect(s.months[11].total_cents).toBeGreaterThanOrEqual(999);
    const day = new Date().toLocaleDateString("en-CA", { timeZone: "Australia/Sydney" }); const x = await call(billing.client, "admin_export_invoices", { p_from: day, p_to: day }); expect(x.some((i: { customer_id: string }) => i.customer_id === c.id)).toBe(true);
    await db.query(`delete from invoices where id = $1`, [id]);
  });
});

describe("operations", () => {
  const hold = async (l: { listingId: string; retailerId: string; productId: string }, cents: number, failed: string[], at = "now()", confidence = 85) => {
    const id = (await one(`insert into price_observations (listing_id, retailer_id, product_id, observed_at, status, amount_cents, currency, confidence, method, source_url) values ($1,$2,$3,${at},'price_changed_unexpectedly',$4,'AUD',$5,'static','https://x.example') returning id`, l.listingId, l.retailerId, l.productId, cents, confidence)).id;
    for (const f of failed) await db.query(`insert into price_validation_results values ($1, $2, false, '')`, [id, f]);
    await db.query(`update product_listings set held_cents = $2, held_count = 1, last_status = 'price_changed_unexpectedly' where id = $1`, [l.listingId, cents]); return id as string;
  };
  const seen = (l: { listingId: string; retailerId: string }, cents: number, ago: string) => db.query(`insert into price_observations (listing_id, retailer_id, observed_at, status, amount_cents, currency, confidence, method, source_url) values ($1,$2,now() - $4::interval,'confirmed',$3,'AUD',90,'static','https://x.example')`, [l.listingId, l.retailerId, cents, ago]);
  const listing = (id: string) => one(`select current_cents, previous_cents, low_cents, high_cents from product_listings where id = $1`, id);
  const review = (id: string, p_decision: string) => call(ops.client, "admin_review_price", { p_observation: id, p_decision, p_reason: why });

  it("asks for a second reading when only the size of a drop was in doubt, so alerts are still sent", async () => {
    const l = await makeListing({ cents: 100000 }); await db.query(`update product_listings set last_confirmed_at = now() - interval '1 day' where id = $1`, [l.listingId]); await seen(l, 100000, "1 day"); const id = await hold(l, 45000, ["expected_range"]);
    expect(await review(id, "approve")).toBe("rechecking"); expect((await listing(l.listingId)).current_cents).toBe(100000);
    expect(await one(`select kind, priority from monitoring_jobs where listing_id = $1`, l.listingId)).toEqual({ kind: "recheck", priority: 5 }); expect((await audited("price.approve", id))[0].actor_id).toBe(ops.id);
  });
  it("publishes a price the tracker would hold again", async () => {
    const l = await makeListing({ cents: 100000 }); await db.query(`update product_listings set last_confirmed_at = now() - interval '1 day' where id = $1`, [l.listingId]); await seen(l, 100000, "1 day"); const id = await hold(l, 10000, ["decimal_place", "expected_range"]);
    expect(await review(id, "approve")).toBe("published"); expect(await listing(l.listingId)).toEqual({ current_cents: 10000, previous_cents: 100000, low_cents: 10000, high_cents: 100000 });
  });
  it("rejects a held price, and withdraws a published one everywhere it was used", async () => {
    const l = await makeListing({ cents: 50000 }); await seen(l, 60000, "2 days"); await seen(l, 50000, "1 hour"); const id = await hold(l, 500, ["decimal_place"]);
    await review(id, "reject"); expect((await listing(l.listingId)).current_cents).toBe(50000); await expect(review(id, "reject")).rejects.toThrow("no_change");
    const wrong = (await one(`select id from price_observations where listing_id = $1 and amount_cents = 50000`, l.listingId)).id; await review(wrong, "reject");
    expect(await listing(l.listingId)).toEqual({ current_cents: 60000, previous_cents: null, low_cents: 60000, high_cents: 60000 }); expect((await one(`select count(*)::int as n from price_history_aggregates where listing_id = $1 and min_cents = 50000`, l.listingId)).n).toBe(0);
    expect((await one(`select status, amount_cents from price_observations where id = $1`, wrong))).toEqual({ status: "rejected", amount_cents: 50000 });
  });
  it("needs evidence before a store is marked allowed, and stops its queue when switched off", async () => {
    const l = await makeListing({ retailer: "Bing Lee" }), before = (await audited("retailer.update", l.retailerId)).length; const base = { access: "unreviewed", allow_browser: true, allow_shared_history: true, min_interval_minutes: 720, max_concurrency: 1, min_delay_seconds: 10, enabled: true, terms_url: "", review_note: "", known_issues: "" };
    const save = (o: object) => call(ops.client, "admin_update_retailer", { p_id: l.retailerId, p: { ...base, ...o }, p_reason: why });
    await expect(save({ access: "allowed" })).rejects.toThrow("review_needed"); await expect(save({ max_concurrency: 2 })).rejects.toThrow("unreviewed_limits"); await expect(save({ min_interval_minutes: 4 })).rejects.toThrow("bad_input"); await expect(save({ access: "root" })).rejects.toThrow("bad_input");
    await save({ access: "allowed", terms_url: "https://www.binglee.com.au/terms", review_note: "Terms read, robots.txt allows product pages", min_interval_minutes: 360, max_concurrency: 2 }); expect((await one(`select reviewed_by from retailer_access_policies where retailer_id = $1`, l.retailerId)).reviewed_by).toBe(ops.id);
    const j = (await one(`insert into monitoring_jobs (kind, listing_id, retailer_id) values ('monitor', $1, $2) returning id`, l.listingId, l.retailerId)).id; await save({ enabled: false }); expect((await one(`select status from monitoring_jobs where id = $1`, j)).status).toBe("cancelled");
    await expect(call(ops.client, "admin_retry_job", { p_job: j, p_reason: why })).rejects.toThrow("check_not_possible"); await save({}); await call(ops.client, "admin_retry_job", { p_job: j, p_reason: why });
    expect((await db.query(`select status from monitoring_jobs where listing_id = $1 order by created_at`, [l.listingId])).rows.map((r) => r.status)).toEqual(["cancelled", "queued"]); expect((await audited("retailer.update", l.retailerId)).length - before).toBe(3);
  });
  it("moves a store page to another product, or to a new one, with the customers who watch it", async () => {
    const a = await makeListing({ name: "Black 128GB" }), b = await makeListing({ name: "Black 256GB" }); const c = await makeUser({ plan: "pro" }); const m = await watch(c.id, [a.listingId], a.productId);
    const review = (await one(`insert into product_match_reviews (listing_id, origin, raised_by) values ($1, 'customer', $2) returning id`, a.listingId, c.id)).id; const fix = (o: object) => call(ops.client, "admin_resolve_match", { p_listing: a.listingId, p_review: null, p_product: null, p_reason: why, ...o });
    await fix({ p_decision: "move", p_product: b.productId, p_review: review }); expect((await one(`select product_id from monitored_products where id = $1`, m)).product_id).toBe(b.productId); expect((await one(`select status from product_match_reviews where id = $1`, review)).status).toBe("accepted");
    await fix({ p_decision: "split" }); const own = (await one(`select product_id, match_status from product_listings where id = $1`, a.listingId)); expect([a.productId, b.productId]).not.toContain(own.product_id); expect(own.match_status).toBe("confirmed");
  });
  it("slows every check when the global minimum is raised", async () => {
    const l = await makeListing(); const hours = async () => { await db.query(`update product_listings set last_checked_at = now(), next_check_at = now() + interval '1 hour' where id = $1`, [l.listingId]); return Number((await one(`select round(extract(epoch from next_check_at - now()) / 3600) as h from product_listings where id = $1`, l.listingId)).h); };
    expect(await hours()).toBe(1); const set = (n: unknown) => call(ops.client, "admin_set_setting", { p_key: "global_min_interval_minutes", p_value: n, p_reason: why });
    await set(1440); expect(await hours()).toBe(24); for (const bad of [4, "60", true, 1.5, null]) await expect(set(bad), String(bad)).rejects.toThrow(/bad_input/); await set(5); expect(await hours()).toBe(1);
  });
  it("sends a failed email again but never a failed SMS", async () => {
    const c = await makeUser(); const add = async (ch: string) => (await one(`insert into notification_deliveries (user_id, channel, template, status) values ($1, $2, 'notice', 'failed') returning id`, c.id, ch)).id; const e = await add("email"), s = await add("sms");
    await call(ops.client, "admin_retry_delivery", { p_id: e, p_reason: why }); await expect(call(ops.client, "admin_retry_delivery", { p_id: s, p_reason: why })).rejects.toThrow("not_retryable");
  });
});

describe("system", () => {
  it("changes the settings for finding prices elsewhere, within their limits, and writes it down", async () => {
    const set = (k: string, v: unknown) => call(ops.client, "admin_set_search_setting", { p_key: k, p_value: v, p_reason: why }), now = async (k: string) => (await one(`select value from system_settings where key = $1`, k)).value;
    await set("elsewhere_enabled", false); expect(await now("elsewhere_enabled")).toBe(false); await set("elsewhere_enabled", true); expect(await now("elsewhere_enabled")).toBe(true); expect((await audited("setting.update", "elsewhere_enabled")).length).toBeGreaterThan(1);
    for (const [k, v] of [["elsewhere_enabled", 1], ["research_hours", 5], ["research_min_confidence", 101], ["research_daily_runs", "3"]] as const) await expect(set(k, v)).rejects.toThrow("bad_input"); await expect(set("maintenance_mode", true)).rejects.toThrow("setting_locked");
  });
  it("keeps the two-step rule out of reach and records setting changes", async () => {
    await expect(call(tech.client, "admin_set_setting", { p_key: "admin_requires_mfa", p_value: true, p_reason: why })).rejects.toThrow("forbidden");
    await call(tech.client, "admin_set_setting", { p_key: "maintenance_mode", p_value: true, p_reason: why }); expect((await anon().rpc("service_status")).data).toEqual({ maintenance: true }); await call(tech.client, "admin_set_setting", { p_key: "maintenance_mode", p_value: false, p_reason: why });
    expect((await audited("setting.update", "maintenance_mode")).slice(0, 2).map((a) => a.after)).toEqual([false, true]);
  });
  it("grants and removes roles, but never one's own", async () => {
    const c = await makeUser(); await call(owner.client, "admin_grant_role", { p_email: c.email.toUpperCase(), p_role: "auditor", p_reason: why }); await expect(call(owner.client, "admin_revoke_role", { p_user: owner.id, p_role: "super_admin", p_reason: why })).rejects.toThrow("own_account");
    await expect(call(owner.client, "admin_grant_role", { p_email: c.email, p_role: "root", p_reason: why })).rejects.toThrow("bad_input"); await call(owner.client, "admin_revoke_role", { p_user: c.id, p_role: "auditor", p_reason: why }); expect((await db.query(`select 1 from user_roles where user_id = $1`, [c.id])).rowCount).toBe(0); expect(await audited("role.grant", c.id)).toHaveLength(1);
  });
  it("reports health and exports the audit trail, which is itself recorded", async () => {
    const h = await call(tech.client, "admin_system_health"); expect(h.database.bytes).toBeGreaterThan(0); expect(h.scheduler.enabled).toBe(true);
    const day = new Date().toLocaleDateString("en-CA", { timeZone: "Australia/Sydney" }); expect((await call(auditor.client, "admin_export_audit", { p_from: day, p_to: day })).length).toBeGreaterThan(10); expect((await one(`select action from administrator_audit_logs where actor_id = $1 order by id desc limit 1`, auditor.id)).action).toBe("audit.export");
  });
  it("logs a privacy incident through to closing", async () => {
    const p = { found_at: "2026-12-01T00:00:00Z", summary: "Export sent to the wrong inbox", information_kinds: "Email addresses", people_affected: 3 }; const id = await call(tech.client, "admin_save_incident", { p_id: null, p, p_reason: why });
    expect((await one(`select assessment_due_at from privacy_incidents where id = $1`, id)).assessment_due_at.toISOString()).toBe("2026-12-31T00:00:00.000Z"); const upd = (o: object) => call(tech.client, "admin_save_incident", { p_id: id, p: { ...p, outcome: "assessing", ...o }, p_reason: why });
    await expect(upd({ close: true })).rejects.toThrow("incident_incomplete"); await expect(upd({ outcome: "notified", reasoning: "Serious harm is likely" })).rejects.toThrow("incident_incomplete"); await upd({ outcome: "not_eligible", reasoning: "Deleted unread, confirmed in writing", close: true }); await expect(upd({})).rejects.toThrow("incident_closed");
    expect((await ops.client.from("privacy_incidents").select("id")).data).toEqual([]); expect((await auditor.client.from("privacy_incidents").select("id").eq("id", id)).data).toHaveLength(1);
  });
  it("publishes a legal version only with a named lawyer, and asks customers to accept it", async () => {
    // Run inside a transaction that is undone, because every other test signs up against the current version.
    const c = await db.connect();
    try {
      await c.query("begin"); await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: tech.id, aal: "aal2" })]); await c.query("savepoint s");
      for (const [v, l, m] of [["1.0", " ", "lawyer_required"], ["1.0-draft", "A Lawyer", "bad_version"]]) { await expect(c.query(`select admin_publish_legal('terms', $1, $2, 'ready')`, [v, l])).rejects.toThrow(m); await c.query("rollback to s"); }
      await expect(c.query(`select admin_publish_legal('terms', '1.0', 'A Lawyer', 'ready')`)).rejects.toThrow("business_placeholder"); await c.query("rollback to s"); await c.query(`select admin_save_business($1, 'Real details')`, [JSON.stringify(REAL)]);
      await c.query(`select admin_publish_legal('terms', '1.0', 'A Lawyer', 'Reviewed and approved')`); expect((await c.query(`select current_legal_versions() ->> 'terms' as v, private.has_accepted($1) as ok`, [support.id])).rows[0]).toEqual({ v: "1.0", ok: false });
    } finally { await c.query("rollback"); c.release(); }
  });
  it("starts with made-up business details that nobody could mistake for a real business", async () => {
    const { data } = await anon().rpc("business_details"); expect(data).toMatchObject({ legal_name: "Placeholder Business Name", abn: "00000000000", contact_email: "contact@example.com", gst_registered: false, is_placeholder: true, placeholders: ["legal_name", "abn", "address", "state", "contact_email"] });
    expect((await anon().from("business_profile").select("*")).data ?? []).toEqual([]); expect((await tech.client.from("business_profile").select("*")).data ?? []).toEqual([]);
    for (const [abn, ok] of [["51824753556", true], ["51824753557", false], ["00000000000", false], ["5182475355", false], ["", false]] as const) expect((await one(`select private.valid_abn($1) as ok`, abn)).ok, abn).toBe(ok);
  });
  it("saves business details through the API staff use", async () => {
    try { await call(tech.client, "admin_save_business", { p: { ...START, legal_name: "Test Trading" }, p_reason: why }); expect((await anon().rpc("business_details")).data.legal_name).toBe("Test Trading"); }
    finally { await call(tech.client, "admin_save_business", { p: START, p_reason: why }); }
  });
  it("replaces business details one by one, checks the ABN, and records each change", async () => {
    // Undone at the end, because the browser tests expect the starting values.
    const c = await db.connect(), save = (o: object) => c.query(`select admin_save_business($1, 'Real details')`, [JSON.stringify({ ...START, ...o })]), details = async () => (await c.query(`select business_details() as d`)).rows[0].d;
    const refused = async (o: object, m: string) => { await c.query("savepoint s"); await expect(save(o)).rejects.toThrow(m); await c.query("rollback to s"); };
    try {
      await c.query("begin"); await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: tech.id, aal: "aal2" })]);
      await refused({}, "no_change"); await refused({ abn: "51 824 753 557" }, "bad_abn"); await refused({ state: "NSW" }, "bad_input"); await refused({ contact_email: "nobody" }, "bad_input"); await refused({ gst_registered: true }, "gst_needs_details");
      await save({ legal_name: REAL.legal_name }); expect((await details()).placeholders).toEqual(["abn", "address", "state", "contact_email"]);
      const sender = async () => Object.fromEntries((await c.query(`select key, value from system_settings where key in ('business_name', 'business_contact')`)).rows.map((r) => [r.key, r.value])); expect(await sender()).toEqual({ business_name: REAL.legal_name, business_contact: "" });
      await save({ ...REAL, abn: "51 824 753 556", gst_registered: true }); expect(await details()).toMatchObject({ ...REAL, gst_registered: true, placeholders: [], is_placeholder: false }); expect((await sender()).business_contact).toBe(REAL.contact_email);
      const log = (await c.query(`select actor_id, before, after, reason from administrator_audit_logs where action = 'business.update' order by id desc limit 1`)).rows[0]; expect(log).toMatchObject({ actor_id: tech.id, reason: "Real details", before: { abn: "00000000000" }, after: { abn: "51824753556", gst_registered: true } });
    } finally { await c.query("rollback"); c.release(); }
  });
});
